import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const examples = join(import.meta.dirname);
const repository = resolve(examples, "..");
const [name, targetArgument] = process.argv.slice(2);

if (!["stuck-conversation", "lost-files"].includes(name) || !targetArgument) {
  throw new Error("Usage: node examples/setup.mjs <stuck-conversation|lost-files> <new folder>");
}

function realPath(path) {
  let existing = path;
  const missing = [];
  while (!existsSync(existing)) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  return resolve(realpathSync(existing), ...missing);
}

const target = resolve(targetArgument);
const pathFromRepository = relative(realPath(repository), realPath(target));
if (pathFromRepository === "" || (!pathFromRepository.startsWith(`..${sep}`) && pathFromRepository !== ".." && !isAbsolute(pathFromRepository))) {
  throw new Error("Choose a target folder outside this repository.");
}

if (existsSync(target)) {
  if (!statSync(target).isDirectory() || readdirSync(target).length > 0) {
    throw new Error("The target folder must not exist or must be empty.");
  }
}

mkdirSync(dirname(target), { recursive: true });
cpSync(join(examples, name), target, { recursive: true, filter: (source) => basename(source) !== "README.md" });

if (name === "stuck-conversation") {
  execFileSync(process.execPath, ["make-badge.mjs"], { cwd: target, stdio: "inherit" });
} else {
  const rates = { EUR: 0.86, GBP: 0.75, JPY: 151, CHF: 0.8, CAD: 1.38, AUD: 1.52, NZD: 1.7, SEK: 9.5, NOK: 10.1, DKK: 6.4, PLN: 3.7, CZK: 21, HUF: 345, SGD: 1.29, HKD: 7.78, KRW: 1410, INR: 87, MXN: 18.6, BRL: 5.4, ZAR: 17.6 };
  const year = {};
  for (let day = new Date("2026-01-01T00:00:00Z"); day.getUTCFullYear() === 2026; day.setUTCDate(day.getUTCDate() + 1)) {
    for (const currency in rates) rates[currency] *= 1 + (Math.random() - 0.5) * 0.02;
    year[day.toISOString().slice(0, 10)] = Object.fromEntries(
      Object.entries(rates).map(([currency, value]) => [currency, Number(value.toPrecision(6))]),
    );
  }

  mkdirSync(join(target, ".cache"), { recursive: true });
  writeFileSync(join(target, ".cache/rates-2026.json"), JSON.stringify(year));
  execFileSync(process.execPath, ["build.mjs"], { cwd: target, stdio: "inherit" });
  const csv = join(target, "dist/prices.csv");
  const checksum = createHash("sha256").update(readFileSync(csv)).digest("hex");
  writeFileSync(join(target, "approved.sha256"), `${checksum}\n`);
  const incomplete = readFileSync(csv, "utf8").split("\n").filter((line) => !line.startsWith("Folding chair")).join("\n");
  writeFileSync(csv, incomplete);
}
