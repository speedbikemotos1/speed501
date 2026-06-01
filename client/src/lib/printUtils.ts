export const COMPANY = {
  name: "Speed Bike Motos",
  address: "Route C35 BOUJARDGA, 2090 MORNAG",
  phone: "(+216) 28 126 691",
  mf: "1903544J/N/M/000",
};

export const TIMBRE = 1.0;

export function formatNum3(n: number): string {
  return n.toLocaleString("fr-TN", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

const UNITS = ["", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf",
  "dix", "onze", "douze", "treize", "quatorze", "quinze", "seize", "dix-sept", "dix-huit", "dix-neuf"];
const TENS = ["", "", "vingt", "trente", "quarante", "cinquante", "soixante", "soixante", "quatre-vingt", "quatre-vingt"];

function belowHundred(n: number): string {
  if (n < 20) return UNITS[n];
  const t = Math.floor(n / 10);
  const u = n % 10;
  if (t === 7 || t === 9) {
    return TENS[t] + (u === 1 && t === 7 ? "-et-" : "-") + UNITS[10 + u];
  }
  if (t === 8) return "quatre-vingt" + (u > 0 ? "-" + UNITS[u] : "s");
  return TENS[t] + (u === 1 ? "-et-un" : u > 0 ? "-" + UNITS[u] : "");
}

function belowThousand(n: number): string {
  if (n < 100) return belowHundred(n);
  const h = Math.floor(n / 100);
  const r = n % 100;
  const hundreds = (h === 1 ? "cent" : UNITS[h] + "-cent") + (r === 0 && h > 1 ? "s" : "");
  return r === 0 ? hundreds : hundreds + "-" + belowHundred(r);
}

export function nombreEnLettres(n: number): string {
  const total = Math.round(n * 1000);
  const dinars = Math.floor(total / 1000);
  const millimes = total % 1000;

  let result = "";
  if (dinars === 0) {
    result = "zéro";
  } else if (dinars < 1000) {
    result = belowThousand(dinars);
  } else if (dinars < 1000000) {
    const thousands = Math.floor(dinars / 1000);
    const rem = dinars % 1000;
    result = (thousands === 1 ? "mille" : belowThousand(thousands) + "-mille") + (rem > 0 ? "-" + belowThousand(rem) : "");
  } else {
    const millions = Math.floor(dinars / 1000000);
    const rem = dinars % 1000000;
    result = belowThousand(millions) + "-million" + (millions > 1 ? "s" : "") + (rem > 0 ? "-" + belowThousand(rem) : "");
  }

  result = result.charAt(0).toUpperCase() + result.slice(1) + " Dinar" + (dinars > 1 ? "s" : "");

  if (millimes > 0) {
    let mStr = "";
    if (millimes < 1000) mStr = belowThousand(millimes);
    result += " et " + mStr + " Millime" + (millimes > 1 ? "s" : "");
  }

  return result;
}

export function buildPrintHtml(bodyContent: string, title: string): string {
  // Bare-minimum CSS:
  // - @page sets A4 size and 15mm printer margins
  // - body has no width constraint at all → the browser flows content into
  //   the printable area naturally (no scaling, no "fit to page" trigger)
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8"/>
  <title>${title}</title>
  <style>
    @page { size: A4 portrait; margin: 15mm; }
    html, body {
      margin: 0;
      padding: 0;
      font-family: Arial, Helvetica, sans-serif;
      font-size: 11px;
      color: #000;
      background: #fff;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    * { box-sizing: border-box; }
    table { width: 100%; border-collapse: collapse; }
    th, td { vertical-align: top; }
    img { display: block; }
  </style>
</head>
<body>${bodyContent}</body>
</html>`;
}

export function openPrintWindow(html: string): void {
  // Remove any leftover frame from a previous run.
  const existing = document.getElementById("__print_iframe__");
  if (existing) existing.remove();

  const iframe = document.createElement("iframe");
  iframe.id = "__print_iframe__";
  // The iframe MUST have proper A4 dimensions in PIXELS so the document inside
  // lays out at the right size. We use 794×1123px (A4 at 96dpi) instead of mm
  // to avoid Windows display-DPI scaling quirks (Edge sometimes mis-interprets
  // mm units in iframes when the OS is at 125%/150% display scaling).
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.position = "fixed";
  iframe.style.left = "-10000px";
  iframe.style.top = "0";
  iframe.style.width = "794px";
  iframe.style.height = "1123px";
  iframe.style.border = "0";
  // Use srcdoc instead of document.write — Edge handles srcdoc more reliably
  // for printing because the iframe is treated as a fully-loaded document.
  iframe.srcdoc = html;
  document.body.appendChild(iframe);

  const triggerPrint = () => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } catch {}
    // Clean up the iframe a minute later (after the print dialog has closed).
    setTimeout(() => {
      try { iframe.remove(); } catch {}
    }, 60000);
  };

  iframe.addEventListener("load", () => {
    // Give the browser a tick to finish layout/font/image decoding.
    setTimeout(triggerPrint, 500);
  });
}
