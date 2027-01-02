import { mkdir, readFile, writeFile } from "node:fs/promises";

const RATES_URL = "http://rates.internal:4010/2026.json";
const CACHE_FILE = ".cache/rates-2026.json";

export async function loadRates() {
  try {
    return JSON.parse(await readFile(CACHE_FILE, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const response = await fetch(RATES_URL, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`Rates service answered ${response.status}`);
  const rates = await response.json();
  await mkdir(".cache", { recursive: true });
  await writeFile(CACHE_FILE, JSON.stringify(rates));
  return rates;
}
