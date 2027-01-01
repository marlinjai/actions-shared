// The entry point of the action. No "was I called directly" check: one that fails
// (a symlinked folder is enough) would end green without having checked anything.
import { main } from "./release-gate.mjs";

process.exitCode = await main(process.env);
