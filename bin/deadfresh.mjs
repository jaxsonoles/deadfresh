#!/usr/bin/env node
// Thin entry. All behaviour lives in src/cli.mjs.
import { main } from '../src/cli.mjs';

const code = await main(process.argv.slice(2));
process.exitCode = code;
// Exit once output is flushed, even if a library left a handle open.
process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
