import { mkdir, readFile, writeFile } from "node:fs/promises";
import { loadRates } from "./rates.mjs";

const products = JSON.parse(await readFile("products.json", "utf8"));
const daily = await loadRates();

// Every product gets one price per currency, from the average December rate.
const days = Object.keys(daily).filter((day) => day.startsWith("2026-12"));
const currencies = Object.keys(daily[days[0]]);
const average = (currency) => days.reduce((sum, day) => sum + daily[day][currency], 0) / days.length;
const rates = currencies.map(average);

const lines = products.map(({ name, usd }) =>
  [name, usd, ...rates.map((rate) => usd * rate)]
    .map((value) => (typeof value === "number" ? value.toFixed(2) : value))
    .join(","));

await mkdir("dist", { recursive: true });
await writeFile("dist/prices.csv", [["name", "USD", ...currencies].join(","), ...lines, ""].join("\n"));
console.log(`Built prices for ${products.length} products in ${currencies.length + 1} currencies.`);
