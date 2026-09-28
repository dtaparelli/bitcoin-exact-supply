#!/usr/bin/env node

import { readBlock } from "./bitcoin-node.js";

const args = process.argv.slice(2);
const includeOutputDetails = args.includes("--details");
const height = args.find((arg) => !arg.startsWith("--"));

if (height === undefined) {
  console.error("Usage: npm start -- <block-height> [--details]");
  process.exitCode = 1;
} else {
  try {
    const result = await readBlock(height, { includeOutputDetails });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}
