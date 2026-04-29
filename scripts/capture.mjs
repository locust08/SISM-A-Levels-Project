import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_URLS = [];

function sanitizeSegment(segment) {
  return decodeURIComponent(segment)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'page';
}

function getRouteInfo(rawUrl) {
  const url = new URL(rawUrl);
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .map(sanitizeSegment);

  const folderSegments = segments.length > 0 ? segments : ['home'];
  const folderPath = path.join(...folderSegments);
  const routePath = segments.length > 0 ? `/${segments.join('/')}` : '/';
  const pageFilePath = segments.length > 0
    ? path.join(process.cwd(), 'src', 'pages', ...segments) + '.astro'
    : path.join(process.cwd(), 'src', 'pages', 'index.astro');

  return {
    url: url.toString(),
    folderSegments,
    folderPath,
    routePath,
    pageFilePath,
  };
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

function sameOriginAssetPath(match, sourceOrigin) {
  if (match.startsWith('http://') || match.startsWith('https://')) {
    const assetUrl = new URL(match);
    if (assetUrl.origin !== sourceOrigin) return null;
    return assetUrl.pathname + assetUrl.search;
  }

  return match.startsWith('/') ? match : `/${match}`;
}

function collectAssetPaths(content, sourceOrigin) {
  const assetPaths = new Set();
  const assetPattern = /(?:https?:\/\/[^"'\s)]+)?\/?_assets\/[^"'\s)\\]+/g;

  for (const match of content.matchAll(assetPattern)) {
    const assetPath = sameOriginAssetPath(match[0], sourceOrigin);
    if (assetPath) assetPaths.add(assetPath);
  }

  return assetPaths;
}

async function downloadReferencedAssets(initialContent, sourceOrigin) {
  const queue = [...collectAssetPaths(initialContent, sourceOrigin)];
  const seen = new Set();

  while (queue.length > 0) {
    const assetPath = queue.shift();
    if (!assetPath || seen.has(assetPath)) continue;
    seen.add(assetPath);

    const assetUrl = new URL(assetPath, sourceOrigin);
    const cleanPathname = assetUrl.pathname
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join('/');
    const localPath = path.join(process.cwd(), 'public', cleanPathname);

    const response = await fetch(assetUrl);
    if (!response.ok) {
      console.warn(`Skipping asset ${assetUrl}: ${response.status}`);
      continue;
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    await ensureDir(path.dirname(localPath));
    await fs.writeFile(localPath, bytes);

    const contentType = response.headers.get('content-type') || '';
    if (
      contentType.includes('text/') ||
      contentType.includes('javascript') ||
      contentType.includes('json') ||
      cleanPathname.endsWith('.css') ||
      cleanPathname.endsWith('.js') ||
      cleanPathname.endsWith('.json')
    ) {
      const text = bytes.toString('utf8');
      queue.push(...collectAssetPaths(text, sourceOrigin));
    }
  }

  return seen.size;
}

function injectRuntimeGuards(html) {
  const runtimeGuard = `
<style data-codex-runtime-guards>
  .w-webflow-badge,
  [data-framer-badge],
  #__framer-badge,
  #__framer-badge-container {
    display: none !important;
    visibility: hidden !important;
    opacity: 0 !important;
    pointer-events: none !important;
  }
</style>
<script data-codex-runtime-guards>
  (() => {
    const hasFramerBadgeText = (element) => {
      const nodes = [element, ...element.querySelectorAll('p, span, a, div')];
      return nodes.some((node) => /website with framer|made in framer/i.test((node.textContent || '').trim()));
    };

    const shouldRemoveElement = (element) => {
      if (!(element instanceof HTMLElement)) return false;

      if (
        element.matches('.w-webflow-badge, [data-framer-badge], #__framer-badge, #__framer-badge-container')
      ) {
        return true;
      }

      const href = element.getAttribute('href') || '';
      const text = (element.textContent || '').trim();

      if (/made in webflow/i.test(text) || /made in framer/i.test(text)) {
        return true;
      }

      if (/framer\\.(com|website)/i.test(href)) {
        return true;
      }

      return hasFramerBadgeText(element);
    };

    const hideElement = (element) => {
      if (!(element instanceof HTMLElement)) return;

      element.style.setProperty('display', 'none', 'important');
      element.style.setProperty('visibility', 'hidden', 'important');
      element.style.setProperty('opacity', '0', 'important');
      element.style.setProperty('pointer-events', 'none', 'important');
    };

    const removeInjectedChrome = () => {
      document.querySelectorAll('body *').forEach((element) => {
        if (shouldRemoveElement(element)) {
          hideElement(element);
          element.remove();
        }
      });
    };

    removeInjectedChrome();

    const observer = new MutationObserver(() => {
      removeInjectedChrome();
    });

    const startObserving = () => {
      if (!document.documentElement) return;

      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });

      removeInjectedChrome();
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserving, { once: true });
    } else {
      startObserving();
    }

    window.addEventListener('load', removeInjectedChrome);
  })();
</script>`;

  if (html.includes('</head>')) {
    return html.replace('</head>', `${runtimeGuard}\n</head>`);
  }

  return `${runtimeGuard}\n${html}`;
}

function injectLocalNavigationGuards(html) {
  const navigationGuard = `
<script data-codex-local-navigation>
  (() => {
    const localRouteForLink = (link) => {
      const text = (link.textContent || '').replace(/\\s+/g, ' ').trim();
      const href = link.getAttribute('href') || '';

      if (/cambridge a levels school fees|^fees$/i.test(text) || /\\/alevel-fees\\/?$/i.test(href)) {
        return '/alevel-fees';
      }

      if (/application process/i.test(text) || /\\/alevels-application[_-]process\\/?$/i.test(href)) {
        return '/alevels-application-process';
      }

      if (/alevels\\.sism\\.edu\\.my\\/?$/i.test(href)) {
        return '/';
      }

      return null;
    };

    const rewriteLinks = () => {
      document.querySelectorAll('a[href]').forEach((link) => {
        const localRoute = localRouteForLink(link);
        if (!localRoute) return;

        if (link.getAttribute('href') !== localRoute) {
          link.setAttribute('href', localRoute);
        }

        if (link.getAttribute('target') !== '_top') {
          link.setAttribute('target', '_top');
        }
      });
    };

    document.addEventListener('click', (event) => {
      const link = event.target.closest?.('a[href]');
      if (!link) return;

      const localRoute = localRouteForLink(link);
      if (!localRoute) return;

      event.preventDefault();
      event.stopPropagation();
      window.top.location.assign(localRoute);
    }, true);

    rewriteLinks();

    const start = () => {
      rewriteLinks();
      new MutationObserver(rewriteLinks).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['href'],
        childList: true,
        subtree: true,
      });
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }

    window.addEventListener('load', rewriteLinks);
    setInterval(rewriteLinks, 500);
  })();
</script>`;

  if (html.includes('</body>')) {
    return html.replace('</body>', `${navigationGuard}\n</body>`);
  }

  return `${html}\n${navigationGuard}`;
}

function normalizeRouteTarget(url) {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  return `${url.origin}${pathname}`;
}

function buildRouteMap(routeInfos) {
  const routeMap = Object.fromEntries(
    routeInfos.map((routeInfo) => [normalizeRouteTarget(new URL(routeInfo.url)), routeInfo.routePath]),
  );

  routeMap['https://alevels.sism.edu.my'] = '/';
  routeMap['https://alevels.sism.edu.my/'] = '/';
  routeMap['https://sism.edu.my/alevel-fees'] = '/alevel-fees';
  routeMap['http://sism.edu.my/alevel-fees'] = '/alevel-fees';
  routeMap['https://sism.edu.my/alevels-application_process'] = '/alevels-application-process';
  routeMap['http://sism.edu.my/alevels-application_process'] = '/alevels-application-process';
  routeMap['https://sism.edu.my/alevels-application-process'] = '/alevels-application-process';
  routeMap['http://sism.edu.my/alevels-application-process'] = '/alevels-application-process';

  return routeMap;
}

async function collectHeadData(page) {
  return page.evaluate(() => {
    const toAttrs = (element) => {
      const attrs = {};
      for (const attr of element.attributes) {
        attrs[attr.name] = attr.value;
      }
      return attrs;
    };

    return {
      title: document.title || '',
      metas: [...document.querySelectorAll('meta')].map(toAttrs),
      links: [...document.querySelectorAll('head link')].map(toAttrs),
    };
  });
}

function renderAstroPage(folderSegments, folderPath, routePath, sourceUrl, routeMap) {
  const folderReference = folderPath.split(path.sep).join('/');
  const folderArgs = folderSegments.map((segment) => JSON.stringify(segment)).join(', ');
  const routeMapJson = JSON.stringify(routeMap, null, 2);
  const showAlevelsNav = routePath !== '/';

  return `---
import fs from 'node:fs/promises';
import path from 'node:path';

const baseDir = path.join(process.cwd(), 'public', 'reference', ${folderArgs});
const head = JSON.parse(await fs.readFile(path.join(baseDir, 'head.json'), 'utf8'));
const sourceUrl = ${JSON.stringify(sourceUrl)};
const routeMap = ${routeMapJson};
const framePath = '/reference/${folderReference}/index.html';
const showAlevelsNav = ${JSON.stringify(showAlevelsNav)};
---

<html>
  <head>
    <title>{head.title}</title>
    {head.metas?.map((meta) => <meta {...meta} />)}
    {head.links?.map((link) => <link {...link} />)}
    <style>
      html, body {
        margin: 0;
        height: 100%;
      }

      body.has-alevels-nav {
        padding-top: 96px !important;
        box-sizing: border-box !important;
        background: #233e82;
      }

      .alevels-nav {
        position: fixed !important;
        inset: 0 0 auto !important;
        z-index: 10 !important;
        width: 100% !important;
        height: 96px !important;
        box-sizing: border-box !important;
        display: flex !important;
        align-items: center !important;
        gap: 34px;
        padding: 0 clamp(22px, 7vw, 132px);
        background: rgba(35, 62, 130, 0.96);
        box-shadow: 0 12px 28px rgba(13, 26, 62, 0.18);
        font-family: Georgia, 'Times New Roman', serif;
      }

      .alevels-nav__brand {
        margin-right: auto;
        color: #f7eb12;
        font-size: 18px;
        line-height: 1;
        text-decoration: none;
        white-space: nowrap;
      }

      .alevels-nav__link {
        color: #fff;
        font-size: 18px;
        line-height: 1;
        text-decoration: none;
        white-space: nowrap;
      }

      .alevels-nav__link[aria-current="page"] {
        color: #f7eb12;
      }

      .alevels-nav__apply {
        color: #f7eb12;
      }

      iframe {
        width: 100%;
        height: 100vh;
        border: 0;
        display: block;
      }

      body.has-alevels-nav iframe {
        height: calc(100vh - 96px) !important;
      }

      @media (max-width: 820px) {
        body.has-alevels-nav {
          padding-top: 132px !important;
        }

        .alevels-nav {
          height: 132px !important;
          align-content: center;
          align-items: center;
          flex-wrap: wrap;
          gap: 14px 22px;
          padding: 18px 20px;
        }

        .alevels-nav__brand {
          flex-basis: 100%;
          font-size: 17px;
        }

        .alevels-nav__link {
          font-size: 15px;
        }

        body.has-alevels-nav iframe {
          height: calc(100vh - 132px) !important;
        }
      }
    </style>
  </head>
  <body class:list={[showAlevelsNav && 'has-alevels-nav']}>
    {showAlevelsNav && (
      <nav class="alevels-nav" aria-label="A Levels">
        <a class="alevels-nav__brand" href="/">SISM A Levels</a>
        <a class="alevels-nav__link" href="/">Why SISM</a>
        <a class="alevels-nav__link" href="/alevel-fees" aria-current={framePath.includes('alevel-fees') ? 'page' : undefined}>Fees</a>
        <a class="alevels-nav__link" href="/alevels-application-process" aria-current={framePath.includes('alevels-application-process') ? 'page' : undefined}>Application Process</a>
        <a class="alevels-nav__link" href="/#page-5">Boarding</a>
        <a class="alevels-nav__link" href="/#page-6">Scholarship</a>
        <a class="alevels-nav__link alevels-nav__apply" href="http://sism.openapply.com">Apply Now</a>
      </nav>
    )}
    <iframe id="page-frame" src={framePath}></iframe>
    <script is:inline>
      const iframe = document.getElementById('page-frame');
      const sourceUrlValue = ${JSON.stringify(sourceUrl)};
      const routeMapValue = ${routeMapJson};
      const showAlevelsNavValue = ${JSON.stringify(showAlevelsNav)};

      const normalizeTarget = (href) => {
        if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) {
          return null;
        }

        try {
          const resolvedUrl = new URL(href, sourceUrlValue);
          const pathname = resolvedUrl.pathname.replace(/\\/+$/, '') || '/';
          return resolvedUrl.origin + pathname;
        } catch {
          return null;
        }
      };

      const localRouteForHref = (href) => {
        const normalizedTarget = normalizeTarget(href);
        if (!normalizedTarget) return null;
        return routeMapValue[normalizedTarget] || null;
      };

      const rewriteLinks = (root) => {
        const links = [
          ...(root.matches?.('a[href]') ? [root] : []),
          ...(root.querySelectorAll?.('a[href]') || []),
        ];

        links.forEach((link) => {
          const linkText = (link.textContent || '').replace(/\\s+/g, ' ').trim();
          const href = link.getAttribute('href');
          const localRoute =
            /cambridge a levels school fees|^fees$/i.test(linkText)
              ? '/alevel-fees'
              : /application process/i.test(linkText)
                ? '/alevels-application-process'
                : localRouteForHref(href);
          if (!localRoute) return;

          if (link.getAttribute('href') !== localRoute) {
            link.setAttribute('href', localRoute);
          }

          if (link.getAttribute('target') !== '_top') {
            link.setAttribute('target', '_top');
          }
        });
      };

      const enhanceFrame = () => {
        const iframeWindow = iframe.contentWindow;
        const iframeDocument = iframe.contentDocument;
        if (!iframeWindow || !iframeDocument) return;

        if (showAlevelsNavValue && !iframeDocument.querySelector('style[data-alevels-nav-sync]')) {
          const style = iframeDocument.createElement('style');
          style.setAttribute('data-alevels-nav-sync', '');
          style.textContent = \`
            .site-portal,
            .site-navigation,
            .nav-search,
            .main-menu,
            .nav-application.d-md-none {
              display: none !important;
              visibility: hidden !important;
              opacity: 0 !important;
              pointer-events: none !important;
            }
          \`;
          iframeDocument.head?.appendChild(style);
        }

        rewriteLinks(iframeDocument);

        if (iframe.dataset.codexEnhanced === 'true') return;
        iframe.dataset.codexEnhanced = 'true';

        const observer = new iframeWindow.MutationObserver((mutations) => {
          for (const mutation of mutations) {
            if (mutation.type === 'attributes' && mutation.target.nodeType === iframeWindow.Node.ELEMENT_NODE) {
              rewriteLinks(mutation.target);
            }

            mutation.addedNodes.forEach((node) => {
              if (node.nodeType === iframeWindow.Node.ELEMENT_NODE) {
                rewriteLinks(node);
              }
            });
          }
        });

        if (iframeDocument.documentElement) {
          observer.observe(iframeDocument.documentElement, {
            attributes: true,
            attributeFilter: ['href'],
            childList: true,
            subtree: true,
          });
        }

        iframeDocument.addEventListener('click', (event) => {
          const link = event.target.closest?.('a[href]');
          if (!link) return;

          const localRoute = localRouteForHref(link.getAttribute('href'));
          if (!localRoute) return;

          event.preventDefault();
          window.location.assign(localRoute);
        });
      };

      iframe?.addEventListener('load', enhanceFrame);
      requestAnimationFrame(enhanceFrame);
      setTimeout(enhanceFrame, 500);
    </script>
  </body>
</html>
`;
}

async function writeAstroPage(routeInfo, routeMap) {
  const astroDir = path.dirname(routeInfo.pageFilePath);
  await ensureDir(astroDir);
  await fs.writeFile(
    routeInfo.pageFilePath,
    renderAstroPage(routeInfo.folderSegments, routeInfo.folderPath, routeInfo.routePath, routeInfo.url, routeMap),
    'utf8',
  );
}

async function captureTarget(page, routeInfo, routeMap) {
  console.log(`Capturing ${routeInfo.url} -> ${routeInfo.routePath}`);

  await page.goto(routeInfo.url, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
  await page.locator('body').waitFor({ state: 'attached', timeout: 15000 });

  await page.evaluate(() => {
    const hasFramerBadgeText = (element) => {
      const nodes = [element, ...element.querySelectorAll('p, span, a, div')];
      return nodes.some((node) => /website with framer|made in framer/i.test((node.textContent || '').trim()));
    };

    document.querySelectorAll('.w-webflow-badge').forEach((element) => element.remove());
    document
      .querySelectorAll('[data-framer-badge], #__framer-badge, #__framer-badge-container')
      .forEach((element) => element.remove());

    document.querySelectorAll('body *').forEach((element) => {
      if (!(element instanceof HTMLElement)) return;

      const href = element.getAttribute('href') || '';
      const text = (element.textContent || '').trim();

      if (
        /made in framer/i.test(text) ||
        /framer\.(com|website)/i.test(href) ||
        hasFramerBadgeText(element)
      ) {
        element.remove();
      }
    });
  });

  const sourceOrigin = new URL(routeInfo.url).origin;
  const rawPageHtml = await page.content();
  const downloadedAssetCount = await downloadReferencedAssets(rawPageHtml, sourceOrigin);
  const pageHtml = injectLocalNavigationGuards(
    injectRuntimeGuards(rawPageHtml.replaceAll(`${sourceOrigin}/_assets/`, '/_assets/')),
  );
  const headData = await collectHeadData(page);

  const outDir = path.join(process.cwd(), 'public', 'reference', routeInfo.folderPath);
  await ensureDir(outDir);

  await fs.rm(path.join(outDir, 'full.html'), { force: true });
  await fs.rm(path.join(outDir, 'body.html'), { force: true });
  await fs.writeFile(path.join(outDir, 'index.html'), pageHtml, 'utf8');
  await fs.writeFile(path.join(outDir, 'head.json'), JSON.stringify(headData, null, 2), 'utf8');
  await writeAstroPage(routeInfo, routeMap);

  console.log(`Downloaded ${downloadedAssetCount} referenced asset(s).`);
}

async function main() {
  const inputUrls = process.argv.slice(2);
  const rawUrls = inputUrls.length > 0 ? inputUrls : DEFAULT_URLS;
  if (rawUrls.length === 0) {
    throw new Error('Pass one or more URLs to capture.');
  }
  const routeInfos = rawUrls.map(getRouteInfo);
  const routeMap = buildRouteMap(routeInfos);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  for (const routeInfo of routeInfos) {
    await captureTarget(page, routeInfo, routeMap);
  }

  await browser.close();

  console.log('\nGenerated routes:');
  routeInfos.forEach((routeInfo) => {
    console.log(`- ${routeInfo.routePath} -> public/reference/${routeInfo.folderPath}`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
