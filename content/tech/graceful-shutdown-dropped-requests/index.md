---
title: "Graceful Shutdown Is On by Default. It Still Failed 334 Requests per Deploy."
date: 2026-12-13T00:10:00Z
draft: false
slug: graceful-shutdown-dropped-requests
description: "Stopping one of two Spring Boot instances behind a proxy failed 306 requests with kill -9, 275 with an immediate shutdown, and 334 with graceful shutdown, which Spring Boot 3.4+ turns on by default. Graceful shutdown saved the requests in progress but refused new ones while the proxy was still sending them. Marking the instance not ready and waiting 5 seconds first brought it to 0, and requests longer than 30 seconds were still cut off until the shutdown timeout was raised."
topics: ["performance", "practices"]
tags: ["spring-boot", "graceful-shutdown", "deployment", "tomcat", "kubernetes", "health-checks"]
related: ["health-checks-that-take-you-down", "second-instance-surprises", "retries-make-outages-worse", "async-unbounded-queue", "swallowed-interrupted-exception"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Tomcat 10.1"]
results:
  - value: "334 → 0"
    label: "failed requests per stopped instance, default vs with a 5 s drain delay"
  - value: "275"
    label: "failed with an immediate shutdown: fewer than the graceful default"
  - value: "35 s"
    label: "when requests still running were cut off, with the default timeout"
---

> **TL;DR:** I ran two instances of a Spring Boot 3.5 app behind a small proxy that checks each instance's readiness every 2 seconds, sent 50 clients' worth of 100 ms requests through it, and stopped one instance the way a deploy does. **`kill -9`** failed **306** requests. A SIGTERM with **`server.shutdown=immediate`** failed **275**. A SIGTERM with Spring Boot's **default**, which has been **graceful shutdown** since 3.4, failed **334**: it let the 25 requests in progress finish, but refused every new connection immediately, while the proxy kept sending traffic for another 0.7 seconds until its next health check. Making the instance report **not ready and wait 5 seconds** before the web server stopped brought it to **0**. A wait of 0.5 s, shorter than the proxy needed to notice, still failed 190. Requests still running **30 seconds** after the web server started shutting down were cut off; raising `spring.lifecycle.timeout-per-shutdown-phase` let them finish.

Every rolling deploy stops old instances while traffic is still coming in. Spring Boot 3.4 turned on graceful shutdown by default, so I assumed this was mostly solved: on SIGTERM, Tomcat waits for active requests to finish before stopping. I wanted to count how many requests a deploy actually fails, with each setting, from the client's side.

## The setup

- **JDK 25**, **Spring Boot 3.5** (embedded **Tomcat 10.1**), with Actuator and its liveness and readiness probes turned on, on a laptop.
- The endpoint sleeps for a given time and returns a string: **100 ms** for normal requests, **60 s** for the long-request tests.
- **Two instances**, A and B, and a **proxy** in front of them, written for the test in about 50 lines of Java. Every **2 seconds**, it calls each instance's `/actuator/health/readiness` and only sends requests to instances that answered `200`, in turn. It **doesn't retry** failed requests on the other instance. If an instance fails mid-request, the client gets a `502`.
- **50 clients** send requests through the proxy in a loop, for 30 seconds. After 10 seconds, I send a signal to instance A and keep the load going. B stays up the whole time, so every failure is caused by stopping A.
- Every request is logged with its start time, duration, status and which instance served it. Times below are relative to the signal.

This is roughly what happens in Kubernetes, a cloud proxy, or any setup where something has to notice an instance is going away before it stops sending traffic to it. The 2-second interval is on the fast side: many setups take several seconds.

## 1. Four ways to stop an instance

| How instance A was stopped | Failed requests | Cut off mid-request | Refused before the proxy noticed |
|---|---:|---:|---:|
| `kill -9` | **306** | 25 | 281 |
| SIGTERM, `server.shutdown=immediate` | **275** | 25 | 250 |
| SIGTERM, default (graceful) | **334** | **0** | **334** |
| SIGTERM, default + 5 s drain delay | **0** | 0 | 0 |

{{< bars title="Failed requests when one of two instances is stopped" unit="" note="50 clients, 100 ms requests, proxy checks readiness every 2 s, about 14,500 requests per run." >}}
kill -9 | 306
SIGTERM, immediate | 275
SIGTERM, graceful (default) | 334
*graceful + 5 s drain delay | 0
{{< /bars >}}

Two different kinds of failures add up here:

1. **Requests in progress when the instance stops.** 25 of the 50 clients had a request running on A at the moment of the signal. `kill -9` and an immediate shutdown cut all 25 off. Graceful shutdown let all 25 finish. That's the part graceful shutdown solves.
2. **New requests sent to an instance that's going away.** The proxy only learns about it at its next health check. In these runs, that took between 0.5 and 0.7 seconds after the signal, and with a 2-second interval it could take up to 2 seconds. Every request the proxy sent to A in that window failed, whatever the shutdown mode.

Graceful shutdown failed the most because of the second kind. As soon as Tomcat's graceful shutdown starts, it **stops accepting new connections**, so the proxy's next requests to A got "connection refused" straight away, for the whole 0.7 seconds:

```text
INFO o.s.b.w.e.tomcat.GracefulShutdown : Commencing graceful shutdown. Waiting for active requests to complete
INFO o.s.b.w.e.tomcat.GracefulShutdown : Graceful shutdown complete
```

The log says the shutdown went well, and from A's point of view it did: every request A accepted was completed. The 334 failures happened in the proxy, on requests A never accepted.

> [!NOTE] A hidden retry
> In the `kill -9` run, the 25 cut-off requests showed up as `ConnectException`, not as broken responses. They had started before the signal, so they were cut off mid-request; the JDK `HttpClient` my proxy uses appears to have retried them once on its own, and the retry then found the port closed. Many proxies retry on another instance when a connection is refused. If yours does, some of these failures would turn into successful retries, but only for requests it considers safe to repeat, like `GET`, and only if it retries on a different instance.

## 2. The fix: stop being ready, wait, then shut down

The proxy has to stop sending traffic **before** the web server stops accepting it. In Kubernetes, the usual way is a `preStop` hook that sleeps for a few seconds before the container gets its SIGTERM. I did the same thing inside the app, so it works with a plain SIGTERM: a `SmartLifecycle` bean that runs before the web server's graceful shutdown, reports `REFUSING_TRAFFIC` on the readiness probe, and waits:

```java
@Component
class DrainDelay implements SmartLifecycle {
  private final ApplicationEventPublisher events;
  private final Duration delay;
  private volatile boolean running;

  DrainDelay(ApplicationEventPublisher events, @Value("${app.drain-delay:0s}") Duration delay) {
    this.events = events;
    this.delay = delay;
  }

  @Override public void start() { running = true; }

  @Override public void stop() {
    // Readiness goes DOWN, but the web server keeps serving requests while the proxy notices.
    AvailabilityChangeEvent.publish(events, this, ReadinessState.REFUSING_TRAFFIC);
    try { Thread.sleep(delay); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    running = false;
  }

  @Override public boolean isRunning() { return running; }

  // Higher phases stop first: this runs before the web server's graceful shutdown.
  @Override public int getPhase() { return Integer.MAX_VALUE; }
}
```

Spring Boot also switches readiness to `REFUSING_TRAFFIC` when the application starts shutting down, but it doesn't wait for anyone to notice: the web server stops accepting connections right after. The wait is the part that's missing. With a **5-second** delay, the timeline was:

| Time after SIGTERM | What happened |
|---:|---|
| 0 s | A reports not ready, keeps serving requests |
| 0.5 s | The proxy's health check sees it and stops sending A new requests |
| 0.5–5 s | A finishes what it has; nothing new arrives |
| 5 s | Tomcat's graceful shutdown starts, with nothing left to wait for |

**0 failed requests** out of 14,174.

The delay has to be **longer than the time the proxy needs to notice**. With a delay of **0.5 s**, the proxy happened to check at 0.885 s, and **190 requests** failed in between. The worst case is the check interval, times the number of failed checks the proxy needs before it removes an instance, plus however long it takes for that change to reach every proxy. In Kubernetes, removing a pod from a Service's endpoints and updating every node also takes time, so a few seconds of margin is common.

## 3. Requests longer than the shutdown timeout

Graceful shutdown doesn't wait forever. Spring Boot gives each shutdown phase **30 seconds** by default (`spring.lifecycle.timeout-per-shutdown-phase`). I added 10 more clients sending **60-second** requests, kept the 5-second drain delay, and stopped A while 5 of those long requests were running on it:

| Shutdown timeout | Long requests on A | Result |
|---|---:|---|
| 30 s (default) | 5 | **all 5 failed**, at **35.07 s** after SIGTERM |
| 90 s | 5 | all 5 completed, at 50.65 s |

With the default, at 35 seconds (5 s of drain delay, then 30 s of graceful shutdown), Tomcat gave up and closed the connections:

```text
INFO o.s.b.w.e.tomcat.GracefulShutdown : Graceful shutdown aborted with one or more requests still active
```

The short requests had no failures in either run. If an endpoint can legitimately take longer than 30 seconds (an export, a slow report, a long poll), either raise the timeout or move that work somewhere a restart doesn't cut it off, like a background job that can resume. In Kubernetes, the pod's `terminationGracePeriodSeconds` (30 s by default) also has to be longer than the drain delay plus the shutdown timeout; otherwise the container is killed with SIGKILL first, whatever Spring is still waiting for.

> [!NOTE] Not measured
> I didn't run this in Kubernetes or behind a production proxy, so the time to notice a stopped instance here (0.5–0.9 s) is only an example. I also didn't test HTTP/2 or WebSocket connections, message consumers, or scheduled jobs that are running at shutdown, which each need their own way of finishing or handing work back.

## The results

Stopping one of two instances, 50 clients, about 14,500 requests per run:

| What | Failed |
|---|---:|
| `kill -9` | 306 |
| SIGTERM, `server.shutdown=immediate` | 275 |
| SIGTERM, graceful (the default since Spring Boot 3.4) | **334** |
| Graceful + 0.5 s drain delay (shorter than the proxy needed) | 190 |
| **Graceful + 5 s drain delay** | **0** |
| 60 s requests, 5 s drain + default 30 s timeout | 5 of 5 cut off at 35 s |
| 60 s requests, 5 s drain + 90 s timeout | 0 |

Graceful shutdown fixes the requests that are already running. It doesn't stop new ones from arriving: that's the job of the readiness probe and a delay long enough for the proxy to act on it.

## The checklist

- [ ] Graceful shutdown is on (the default since Spring Boot 3.4; set `server.shutdown=graceful` on older versions)
- [ ] The instance reports not ready and keeps serving for a few seconds before the web server stops (a `preStop` sleep, or a lifecycle bean like the one above)
- [ ] That delay is longer than the proxy's check interval × the failures it needs, plus margin
- [ ] Readiness probes point at `/actuator/health/readiness`, not at a check that stays green during shutdown
- [ ] `spring.lifecycle.timeout-per-shutdown-phase` is longer than the slowest legitimate request
- [ ] `terminationGracePeriodSeconds` (or the platform's equivalent) is longer than the drain delay plus the shutdown timeout
- [ ] Deploys are tested under load, counting failed requests from the client's side, not from the app's logs
