// ============================================================
// DYNAMIC EMBED SCRIPT — Multi-tenant QuickReplyBot
// ============================================================
// Paste this on any website to load the chatbot:
//
//   <script src="https://YOUR-DOMAIN.vercel.app/embed-dynamic.js" data-slug="your-client-slug"></script>
//
// The script reads the data-slug attribute, creates an iframe
// pointing to the dynamic widget, and handles open/close.
// No dependencies, no conflicts with the client's website.
// ============================================================

(function() {
  'use strict';

  // Find the current script tag and read the data-slug attribute
  var scripts = document.getElementsByTagName('script');
  var currentScript = scripts[scripts.length - 1];
  var slug = currentScript.getAttribute('data-slug');

  if (!slug) {
    console.error('[QuickReplyBot] Missing data-slug attribute on embed script tag.');
    return;
  }

  // Derive the widget URL from the script's own src
  var scriptSrc = currentScript.getAttribute('src');
  var baseUrl = '';
  if (scriptSrc && scriptSrc.indexOf('://') !== -1) {
    // Absolute URL — extract origin
    var a = document.createElement('a');
    a.href = scriptSrc;
    baseUrl = a.protocol + '//' + a.host;
  }
  // If relative src (e.g. "/embed-dynamic.js"), baseUrl stays empty (same origin)

  var WIDGET_URL = baseUrl + '/widget.html?slug=' + encodeURIComponent(slug);

  // Create launcher button
  var launcher = document.createElement('div');
  launcher.id = 'qrb-chat-launcher';
  launcher.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="white"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H6l-2 2V4h16v12z"/></svg>';
  launcher.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:99998;width:60px;height:60px;border-radius:50%;background:#0D9488;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 4px 16px rgba(13,148,136,0.4);transition:transform 0.2s;';

  // Create iframe container
  var container = document.createElement('div');
  container.id = 'qrb-chat-container';
  container.style.cssText = 'position:fixed;bottom:100px;right:24px;z-index:99999;width:380px;height:560px;max-width:calc(100vw - 32px);max-height:calc(100vh - 140px);display:none;border-radius:16px;overflow:hidden;box-shadow:0 8px 32px rgba(0,0,0,0.12);';

  var iframe = document.createElement('iframe');
  iframe.src = WIDGET_URL;
  iframe.style.cssText = 'width:100%;height:100%;border:none;border-radius:16px;';
  iframe.allow = 'microphone';
  container.appendChild(iframe);

  var isOpen = false;
  launcher.addEventListener('click', function() {
    isOpen = !isOpen;
    container.style.display = isOpen ? 'block' : 'none';
    launcher.style.transform = isOpen ? 'scale(0.9)' : 'scale(1)';
    launcher.innerHTML = isOpen
      ? '<svg width="24" height="24" viewBox="0 0 24 24" fill="white"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>'
      : '<svg width="28" height="28" viewBox="0 0 24 24" fill="white"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H6l-2 2V4h16v12z"/></svg>';
  });

  // Mobile: full screen
  if (window.innerWidth <= 440) {
    container.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:99999;width:100%;height:100%;max-width:100%;max-height:100%;display:none;';
    iframe.style.borderRadius = '0';
  }

  document.body.appendChild(launcher);
  document.body.appendChild(container);
})();
