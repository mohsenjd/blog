# SEO Setup Guide

## What's Already Done ✅

1. **Person Schema** - Added to `/about/` page for name recognition
2. **Enhanced About Page** - Keywords: Mohsen Mohammadi, Java, Spring Boot, backend engineering
3. **Meta Tags** - All pages have proper descriptions and Open Graph
4. **Structured Data** - JSON-LD on all posts
5. **Sitemap** - Auto-generated at `/sitemap.xml`
6. **robots.txt** - Enabled for crawler access
7. **RSS Feeds** - Available for content discovery

## Next Steps (After Deployment)

### 1. Google Search Console (Priority #1)

**Verify ownership** using meta tag method:

1. Go to: https://search.google.com/search-console
2. Click "Add Property"
3. Enter: `blog.coffeecoded.dev`
4. Choose: "HTML tag" verification method
5. Google gives you something like: `<meta name="google-site-verification" content="abc123...">`
6. Copy the `abc123...` part
7. Add to `hugo.toml`:
   ```toml
   [params]
     googleSiteVerification = "abc123..."
   ```
8. Rebuild and deploy
9. Click "Verify" in Search Console

**Submit sitemap:**
- In Search Console, go to Sitemaps
- Submit: `https://blog.coffeecoded.dev/sitemap.xml`

### 2. Build Backlinks

Add blog URL to:
- [ ] GitHub profile: https://github.com/mohsenjd
- [ ] LinkedIn: Add to "Contact Info" → Websites
- [ ] Twitter/X bio (if you have one)
- [ ] Dev.to profile
- [ ] Any other profiles

### 3. Social Media Consistency

Use these exact names everywhere:
- **Personal**: Mohsen Mohammadi
- **Brand**: Coffee Coded

### 4. Optional: Bing Webmaster Tools

Same as Google but for Bing:
- https://www.bing.com/webmasters
- Add site and submit sitemap

## Expected Results

**Branded Searches** ("Coffee Coded", "Mohsen Mohammadi"):
- Week 1-2: Indexed by Google
- Week 2-4: Appears in results
- Month 2: First page for brand name

**Topic Searches** ("HttpClient connection pool", "Java foreign keys"):
- Depends on content quality and backlinks
- Build gradually over months

## Monitoring

Check Search Console monthly for:
- Indexing status
- Search queries bringing traffic
- Any crawl errors
- Page performance

## Files Created

- `/layouts/page/about.html` - About page with Person schema
- `/static/google-verification-template.html` - Verification file template (not used if using meta tag method)
- `/layouts/partials/head.html` - Updated with verification meta tag support
