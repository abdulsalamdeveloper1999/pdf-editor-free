// Anonymous usage counts with Umami Cloud: no cookies, no IP kept, and never
// file names, text or document content. Only the website counts; the desktop
// app and local dev send nothing.
const SITE = "pdf.asdevify.uk";
const WEBSITE_ID = "53969a6c-24c2-46a9-989d-29ceb506cafd"; // Umami > Websites > pdf.asdevify.uk > Website ID

if (WEBSITE_ID && globalThis.location?.hostname === SITE) {
  const s = document.createElement("script");
  s.defer = true;
  s.src = "https://cloud.umami.is/script.js";
  s.dataset.websiteId = WEBSITE_ID;
  document.head.append(s);
}

export const track = (event, data) => globalThis.umami?.track(event, data);
