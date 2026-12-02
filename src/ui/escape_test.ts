/**
 * escapeHtml is what stands between another player's bytes and this page's
 * innerHTML: a registered name may contain any character from U+0020 up
 * (the XayaAccounts policy), and names, relayed action types and error
 * reasons are all drawn into markup by main.ts.
 *
 * Run:  npm run build && node dist/ui/escape_test.js
 */
import { escapeHtml } from "./modal.js";

const hostile = [
  `<img src=x onerror=alert(1)>`,
  `"><script>alert(1)</script>`,
  `a' onmouseover='alert(1)`,
  `&lt;already&gt;`,
];
for (const name of hostile) {
  const out = escapeHtml(name);
  if (/[<>"']/.test(out))
    throw new Error(`[escape] ${JSON.stringify(name)} still carries markup: ${out}`);
  // Reversible, so what the player sees is the name exactly as registered.
  const back = out.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  if (back !== name) throw new Error(`[escape] ${JSON.stringify(name)} does not round-trip`);
}
if (escapeHtml("alice (Lv3) @ hub") !== "alice (Lv3) @ hub")
  throw new Error("[escape] plain text was changed");
console.log("[escape] ✓ OK");
