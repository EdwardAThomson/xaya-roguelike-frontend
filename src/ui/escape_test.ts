/**
 * escapeHtml is what stands between another player's bytes and this page's
 * innerHTML: a registered name may contain any character from U+0020 up
 * (the XayaAccounts policy), and names, relayed action types and error
 * reasons are all drawn into markup by main.ts.
 *
 * Run:  npm run build && node dist/ui/escape_test.js
 */
import { escapeHtml } from "./modal.js";
import { isValidPlayerName, MAX_PLAYER_NAME_BYTES } from "../net/validator.js";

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

// The name rule, on the same vectors as the GSP's RegisterNameRule test
// (tests/moveprocessor_tests.cpp): the two must agree on every one.
const goodNames = ["a", "alice", "Alice", "bot_7", "m1700000000_3", "ui-abc123", "a.b",
                   "x".repeat(MAX_PLAYER_NAME_BYTES)];
const badNames = ["", "x".repeat(MAX_PLAYER_NAME_BYTES + 1), "<img src=x onerror=alert(1)>",
  "a<b", "a>b", "a&b", 'a"b', "a'b", "a`b", "a b", " alice", "alice ",
  "a/b", "a\\b", "a=b", "a;b", "a:b", "a,b", "a@b", "a#b", "a%b",
  "a\tb", "a\nb", "alice\n", "a\0b", "a\x7fb",
  "al\u0456ce", "alice\u200b", "\u202eecila", "\u00e9", "\ufffd"];
for (const n of goodNames)
  if (!isValidPlayerName(n)) throw new Error(`[escape] name ${JSON.stringify(n)} was refused`);
for (const n of badNames)
  if (isValidPlayerName(n)) throw new Error(`[escape] name ${JSON.stringify(n)} was accepted`);
console.log("[escape] ✓ OK");
