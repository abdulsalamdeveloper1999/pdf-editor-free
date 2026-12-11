// Prices and checkout links come from one place, src/pro.js, which the editor
// uses too. Also writes the page's structured data from them.
import { CHECKOUT, PLANS, launchFree } from "../src/pro.js";
import { track } from "../src/track.js";

// Launch offer copy: shown until the date in src/pro.js, then the usual copy comes back.
if (launchFree()) {
  document.getElementById("launch-price").textContent = PLANS[0].price;
  for (const el of document.querySelectorAll("[data-launch]")) el.hidden = false;
  for (const el of document.querySelectorAll("[data-launch-off]")) el.hidden = true;
}

const tpl = document.getElementById("plan");
for (const p of PLANS) {
  const card = tpl.content.firstElementChild.cloneNode(true);
  if (p.id === "yearly") card.classList.add("best");
  card.querySelector("h3").textContent = p.name;
  card.querySelector(".amount span").textContent = p.price;
  card.querySelector(".amount small").textContent = p.per;
  card.querySelector("p").textContent = p.note ? `All Pro tools. ${p.note}.` : "All Pro tools, cancel any time.";
  const a = card.querySelector("a");
  a.href = CHECKOUT[p.id] || "/app/";
  if (!CHECKOUT[p.id]) a.removeAttribute("target");
  a.onclick = () => track("plan-clicked", { plan: p.id, from: "landing" });
  tpl.before(card);
}

const ld = document.createElement("script");
ld.type = "application/ld+json";
ld.textContent = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "PDF Owner",
  applicationCategory: "BusinessApplication",
  operatingSystem: "Web browser, macOS",
  description: document.querySelector('meta[name="description"]').content,
  offers: [{ "@type": "Offer", name: "Free", price: "0", priceCurrency: "USD" }].concat(
    PLANS.map((p) => ({ "@type": "Offer", name: `Pro ${p.name}`, price: p.price.replace("$", ""), priceCurrency: "USD" })),
  ),
  publisher: { "@type": "Organization", name: "asdevify" },
});
document.head.append(ld);
