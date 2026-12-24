---
title: "Health Checks That Take Your App Down: 5 Ways"
date: 2026-12-03T00:01:00Z
draft: false
slug: health-checks-that-take-you-down
description: "A liveness probe that checks the database, restarts that turn a short outage into a long one, a health check stuck waiting for the connection pool, a check of another service with no timeout, and a slow startup that never finishes. Five ways health checks cause outages, each reproduced with Spring Boot and PostgreSQL."
topics: ["performance", "practices"]
tags: ["spring", "health-checks", "kubernetes", "hikaricp", "postgresql"]
related: ["second-instance-surprises", "apache-httpclient-defaults", "load-testing-pitfalls", "oomkilled-but-the-heap-was-fine", "metrics-tags-crash-the-app", "error-rate-says-zero", "jdk25-aot-cache-startup", "graceful-shutdown-dropped-requests", "database-restart-connection-pool", "circuit-breaker-measured"]
tested_with: ["Spring Boot 3.5", "Hibernate 6.6", "PostgreSQL 18"]
---

> **TL;DR:** A **liveness** probe answers one question: "is this process broken, so that restarting it would help?" If it checks the database, a short database outage restarts **every instance at once**, and the restarted apps can't even start. A health check that waits for the connection pool fails exactly when the app is busiest. A check of another service with no timeout can use up every web server thread. And a slow startup with no startup probe gets restarted forever. Use Spring Boot's `/actuator/health/liveness` and `/actuator/health/readiness` groups, keep dependencies out of liveness, and give every check a timeout.

Health checks are supposed to make an app more reliable: the platform asks each instance "are you OK?", and restarts it or stops sending it traffic when the answer is no. Most teams set them up once, copy a probe from another service, and never look at them again.

But a health check is code that runs **all the time**, on **every instance**, and has the power to restart them. When it asks the wrong question, it doesn't just report an outage. It causes one.

I reproduced five ways this happens with **Spring Boot 3.5.0** (Actuator, HikariCP, Hibernate 6.6) and **PostgreSQL 18**, in a small bookstore app with three instances. Instead of a real cluster, I used a small script that does what Kubernetes' kubelet does with a liveness probe: call the health URL with a 1-second timeout, restart the instance after 3 failures in a row, and wait longer and longer before restarting an instance that keeps crashing. Every output below is copied from those runs (times are seconds since the start of the run).

## 1. A liveness probe that checks the database restarts everything

The easiest probe to set up is the one Spring Boot gives you out of the box:

```yaml
livenessProbe:
  httpGet:
    path: /actuator/health
    port: 8080
```

`/actuator/health` combines **every** health indicator in the app. With a `DataSource` on the classpath, that includes `db`, a check that the database is reachable.

So I stopped the database at t=30s, for 90 seconds. (I made the probe run every 2 seconds instead of Kubernetes' default 10, so the demo is faster. With the defaults, everything below just happens a bit later.)

```
[t=30s] >>> database stopped
[t=31s] app1: probe failed (000) 1/3
[t=34s] app1: probe failed (000) 2/3
[t=37s] app1: probe failed (000) 3/3
[t=37s] app1: liveness failed, restarting (restart #1)
[t=37s] app2: liveness failed, restarting (restart #1)
[t=37s] app3: liveness failed, restarting (restart #1)
```

All three instances, restarted within the same second. Of course: they all share one database, so they all fail the same check at the same time.

Restarting didn't help, because **nothing was wrong with the apps**. Restarting a process can fix a deadlock or a memory leak in that process. It can't fix a database that's down. And it hurt pages that had nothing to do with the database: the bookstore's `/about` page doesn't use the database at all, yet it went down with everything else.

## 2. Restarting makes the outage longer

It gets worse. Here's what happened next:

```
[t=76s] app1: process exited (crash), restart #2 after 10s back-off
[t=93s] app1: process exited (crash), restart #3 after 20s back-off
[t=119s] app1: process exited (crash), restart #4 after 40s back-off
[t=120s] >>> database started again
[t=165s] app1: up (startup took 6s)
```

(app2 and app3 did exactly the same.)

Two things went wrong.

**The restarted apps couldn't start.** A running app copes with a missing database: requests that need it fail, everything else works. But at startup, Hibernate connects to the database to find out what kind of database it is, and without it, the app refuses to start:

```
WARN  o.h.e.j.e.i.JdbcEnvironmentInitiator : HHH000342: Could not obtain connection to query metadata
ERROR o.s.boot.SpringApplication : Application run failed
...
Caused by: org.hibernate.HibernateException: Unable to determine Dialect without JDBC metadata (please set 'jakarta.persistence.jdbc.url' for common cases or 'hibernate.dialect' when a custom Dialect implementation must be provided)
```

So every restart ended in a crash, and Kubernetes does what it does with crashing containers: it waits longer before each new attempt (10, 20, 40 seconds, up to 5 minutes).

**Recovery waited for the back-off.** The database came back at t=120s. The apps came back at t=165s, **45 seconds later**, because they were in the middle of a 40-second back-off. With a longer outage, the wait can reach 5 minutes.

Also notice that the first restart took almost 40 seconds (t=37s to t=76s). The app shuts down gracefully, waiting for running requests to finish, and the running requests were the health checks themselves, each stuck for 30 seconds waiting for a database connection:

```
WARN  o.s.b.a.health.HealthEndpointSupport : Health contributor org.springframework.boot.actuate.jdbc.DataSourceHealthIndicator (db) took 30011ms to respond
```

In total, the `/about` page, which never needed the database, failed **240 times** during the 90-second outage, and **123 more times** after the database was already back.

**The fix:** use Spring Boot's separate **liveness** and **readiness** health groups:

```properties
# on by default when the app runs on Kubernetes
management.endpoint.health.probes.enabled=true
```

```yaml
livenessProbe:
  httpGet:
    path: /actuator/health/liveness
    port: 8080
readinessProbe:
  httpGet:
    path: /actuator/health/readiness
    port: 8080
```

By default, these groups contain **only the app's own state**, not the database or any other dependency. I ran exactly the same 90-second outage again:

```
[t=30s] >>> database stopped
[t=120s] >>> database started again
```

No restarts. Not one `/about` request failed. Requests that needed the database failed while it was down, and worked again **immediately** after it came back:

```
GET /actuator/health           -> 503 in 0.007s
GET /actuator/health/liveness  -> 200 in 0.002s
GET /actuator/health/readiness -> 200 in 0.002s
GET /about                     -> 200 in 0.003s
GET /books                     -> 500 in 30.040s
== database back
GET /books                     -> 200 in 0.064s
```

`/actuator/health` still reports the database as `DOWN`, which is exactly what you want on a dashboard or in an alert. It just shouldn't decide whether to restart the app.

(Notice the 30 seconds `/books` took to fail: that's HikariCP's `connectionTimeout`, which is 30 seconds by default. That's a separate problem, but worth knowing.)

## 3. The health check waits for the connection pool

This one happens with the database perfectly healthy.

The app has a slow report that holds a database connection for 40 seconds. HikariCP's default pool has 10 connections. I started 10 reports on one instance, with `/actuator/health` as the liveness probe again:

```
[t=10s] >>> 10 reports started
[t=11s] app1: probe failed (000) 1/3
[t=14s] app1: probe failed (000) 2/3
[t=17s] app1: probe failed (000) 3/3
[t=17s] app1: liveness failed, restarting (restart #1)
[t=47s] report 1: 000 after 37.3s
...
[t=47s] report 10: 000 after 37.3s
[t=52s] app1: up (startup took 2s)
```

The `db` health check needs a connection too. All 10 were in use, so it waited for one, the probe gave up after 1 second, and after 3 of those the instance was restarted. The shutdown waited 30 seconds for the reports, then gave up on them: **all 10 reports were lost**, with no response at all. And while the instance was restarting, `/about` failed **33 times** out of 70.

The app wasn't broken. It was **busy**, which is precisely when you don't want to restart it. A health check that shares the connection pool with real work turns high load into a restart, and the restart throws the work away, so the clients retry and the load gets even higher.

**The fix:** the same as in section 1. With `/actuator/health/liveness` as the probe, the same 10 reports:

```
[t=50s] report 1: 200 after 40.0s
...
[t=50s] report 10: 200 after 40.0s
```

All 10 finished, and `/about` answered all 70 requests.

## 4. A check of another service, with no timeout

Many apps add their own health indicators. The bookstore calls a shipping service, so someone added a check for it:

```java
@Component("shipping")
class ShippingHealth implements HealthIndicator {
    private final HttpClient client = HttpClient.newHttpClient();

    public Health health() {
        try {
            var res = client.send(HttpRequest.newBuilder(URI.create(url)).build(),
                                  HttpResponse.BodyHandlers.discarding());
            return res.statusCode() == 200 ? Health.up().build() : Health.down().build();
        } catch (Exception e) {
            return Health.down(e).build();
        }
    }
}
```

There are two problems here.

**The first: it reports a problem with another service as a problem with this one.** With the shipping service down, all three instances answer `503`, even though everything else in the bookstore works fine:

```
app1 /actuator/health -> 503    app1 /books -> 200
app2 /actuator/health -> 503    app2 /books -> 200
app3 /actuator/health -> 503    app3 /books -> 200
```

If `/actuator/health` is the **readiness** probe, or the load balancer's health check, every instance is taken out of service at the same moment. A problem in one feature (shipping) becomes a complete outage of the store.

**The second: there's no timeout.** Java's `HttpClient` waits **forever** by default. I replaced the shipping service with one that accepts connections and never answers:

```
app1 /actuator/health -> 000 in 100.002s
```

No answer after 100 seconds; it would have waited longer. The probe gives up after 1 second, but the health check keeps running on the server, holding one of Tomcat's 200 request threads. I sent 200 health checks, and then:

```
after 200 health checks: /about -> 000 in 10.002s
after 200 health checks: /books -> 000 in 10.005s
```

The entire app stopped answering. A single probe every 10 seconds gets there in about 33 minutes; add a load balancer and a monitoring tool checking the same endpoint, and it's much sooner.

**The fixes:**

- **Give every check a timeout**, shorter than the probe's. With a 2-second timeout, the same hung shipping service gives a fast answer, and the app keeps working:

  ```
  one health check -> {"status":"DOWN"} [503 in 2.008s]
  after 200 health checks: /about -> 200 in 0.002s
  ```

- **Keep other services out of liveness and readiness.** Spring Boot's probe groups already leave custom indicators out by default. In my run, readiness stayed `200` while shipping was down. Keep it that way: let the `shipping` check show up in `/actuator/health`, on a dashboard, and in an alert, where a person can decide what to do.
- If a dependency really must be in readiness, ask yourself what happens when it's down for **every instance at once**. Usually the answer is "nothing can serve traffic", and that's worse than serving some of it.

## 5. A slow startup gets restarted forever

The bookstore loads a catalog cache when it starts, which takes 40 seconds. It's done while the app's beans are being created:

```java
@Component
class CatalogCache {
    @PostConstruct
    void warmUp() { load(); }   // 40 seconds
}
```

The liveness probe now uses `/actuator/health/liveness`, the right endpoint, with Kubernetes' **default** timings: every 10 seconds, 1-second timeout, 3 failures. And no startup probe:

```
[t=10s] app1: probe failed (000) 1/3
[t=21s] app1: probe failed (000) 2/3
[t=31s] app1: probe failed (000) 3/3
[t=31s] app1: liveness failed, restarting (restart #1)
[t=52s] app1: probe failed (000) 1/3
[t=63s] app1: probe failed (000) 2/3
[t=73s] app1: probe failed (000) 3/3
[t=73s] app1: liveness failed, restarting (restart #2)
...
[t=115s] app1: liveness failed, restarting (restart #3)
```

The web server only starts **after** all beans are created, so for 40 seconds nothing answers the probe. Kubernetes gives up after 30 seconds and restarts it, and the next attempt takes 40 seconds too. **The app never starts.** It works on every laptop and in every test, then one day the cache grows a bit, startup crosses 30 seconds, and the deployment is stuck.

**The fixes:**

- **Do slow warm-up work after startup**, in an `ApplicationRunner`. Spring Boot marks the app as *live* when the context has started, but only marks it *ready* after the runners have finished. That's exactly the right signal: "don't restart me, but don't send me traffic yet":

  ```java
  @Bean
  ApplicationRunner warmUpCatalog(CatalogCache cache) {
      return args -> cache.load();
  }
  ```

  ```
  [t=10s]   liveness=200 readiness=503
  [t=20s]   liveness=200 readiness=503
  [t=30s]   liveness=200 readiness=503
  [t=40s]   liveness=200 readiness=503
  [t=50s]   liveness=200 readiness=200
  ```

  Started once, no restarts, and no traffic until the cache was loaded.

- **Add a startup probe** for apps that are simply slow to start. Kubernetes doesn't run the liveness probe until the startup probe has succeeded, so a generous startup probe protects the start without making liveness slow to react later:

  ```yaml
  startupProbe:
    httpGet:
      path: /actuator/health/liveness
      port: 8080
    periodSeconds: 10
    failureThreshold: 30    # up to 5 minutes to start
  ```

## The checklist

- [ ] The liveness probe uses **`/actuator/health/liveness`**, not `/actuator/health`
- [ ] Liveness checks **nothing outside the process**: no database, no cache, no other services
- [ ] Readiness doesn't include a dependency that's **shared by all instances**, unless you've decided that "all instances out" is the right result
- [ ] Every custom health check has a **timeout**, shorter than the probe's timeout
- [ ] Slow warm-up runs in an **`ApplicationRunner`**, or there's a **startup probe**
- [ ] `/actuator/health` (with all the dependencies) feeds **dashboards and alerts**, not restarts
- [ ] Someone has tested what happens to the app when the **database stops** for a few minutes
