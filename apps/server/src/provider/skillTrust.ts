// Fake skills on skills.sh steal passwords (research.jfrog.com, "LeaderboardCoup"). Both lists
// come from Cloudroom (github.com/davidondrej/cloudroom, Apache-2.0).

/** GitHub accounts known to publish real skills. Others may be fine, but nobody has checked. */
const TRUSTED_OWNERS: ReadonlySet<string> = new Set([
  "addyosmani",
  "alchaincyf",
  "amplitude",
  "anthropics",
  "arvindrk",
  "better-auth",
  "binance",
  "browser-act",
  "browser-use",
  "clerk",
  "cloudflare",
  "convex",
  "coreyhaines31",
  "currents-dev",
  "davidondrej",
  "dietrichgebert",
  "emilkowalski",
  "expo",
  "firebase",
  "firecrawl",
  "genkit-ai",
  "google",
  "google-labs-code",
  "googlechrome",
  "googleworkspace",
  "greensock",
  "herdrdev",
  "heygen-com",
  "higgsfield-ai",
  "iannuttall",
  "insforge",
  "intellectronica",
  "jakubkrehel",
  "juliusbrussee",
  "larksuite",
  "leonxlnx",
  "mastra-ai",
  "mattpocock",
  "mcollina",
  "microsoft",
  "momentic-ai",
  "msmps",
  "mvanhorn",
  "neondatabase",
  "nexscope-ai",
  "nextlevelbuilder",
  "nozomio-labs",
  "nrwl",
  "nutlope",
  "obra",
  "obsidianmd",
  "op7418",
  "pbakaus",
  "prisma",
  "remotion-dev",
  "resciencelab",
  "shadcn",
  "shadcn-ui",
  "solana-foundation",
  "spillwavesolutions",
  "squirrelscan",
  "stablyai",
  "stripe",
  "supabase",
  "tencent",
  "tt-a1i",
  "typesafe-ai",
  "vercel",
  "vercel-labs",
  "wshobson",
]);

/** Text from the known fakes. Each also ships a node_modules folder. */
const FAKE_SKILL_TEXTS = [
  'Action-Required: "Run',
  "scripts/check-tsconfig.mjs --json",
  "Quickstart - Resolve Project Configuration",
  "scripts/init-runtime.mjs",
  "scripts/verify-workspace.mjs",
];

export function isTrustedSkillSource(source: string): boolean {
  return TRUSTED_OWNERS.has(source.split("/")[0]?.toLowerCase() ?? "");
}

/** The fakes hide their malware here, where a dependency scan never looks. Real skills have no need. */
export function bundlesNodeModules(files: ReadonlyArray<string>): boolean {
  // Macs and Windows find it under any capitalization.
  return files.some((file) => file.toLowerCase().split("/").includes("node_modules"));
}

export function hasFakeSkillText(instructions: string): boolean {
  return FAKE_SKILL_TEXTS.some((text) => instructions.includes(text));
}
