import { copyFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const source = "node_modules/xlsx/dist/xlsx.full.min.js";
const target = "vendor/xlsx.full.min.js";
await mkdir(dirname(target), { recursive: true });
await copyFile(source, target);
console.log("SheetJS copiado a vendor/");