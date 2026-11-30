#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { readAppVersion } from './version.mjs';

function parseArgs(argv) {
  const args = new Map();
  for (let i = 2; i < argv.length; i += 2) {
    args.set(argv[i], argv[i + 1]);
  }
  return args;
}

function git(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

export function computeNextRpi4Tag(appVersion, existingTags) {
  const prefix = `v${appVersion}-rpi4.`;
  let maxRevision = 0;
  for (const tag of existingTags) {
    if (!tag.startsWith(prefix)) continue;
    const revStr = tag.slice(prefix.length);
    if (/^\d+$/.test(revStr)) {
      const rev = Number.parseInt(revStr, 10);
      if (rev > maxRevision) maxRevision = rev;
    }
  }
  return `${prefix}${maxRevision + 1}`;
}

export function findPreviousRpi4Tag(existingTags, excludeTag = '') {
  for (const tag of existingTags) {
    if (tag && tag !== excludeTag) return tag;
  }
  return '';
}

function groupCommits(commits, repoSlug) {
  const groups = {
    perf: [],
    feat: [],
    fix: [],
    other: [],
  };

  for (const { fullHash, shortHash, subject } of commits) {
    const link = `[\`${shortHash}\`](https://github.com/${repoSlug}/commit/${fullHash})`;
    const line = `- ${subject} (${link})`;
    if (/^perf(\([^)]*\))?:/i.test(subject)) {
      groups.perf.push(line);
    } else if (/^feat(\([^)]*\))?:/i.test(subject)) {
      groups.feat.push(line);
    } else if (/^fix(\([^)]*\))?:/i.test(subject)) {
      groups.fix.push(line);
    } else {
      groups.other.push(line);
    }
  }

  const sections = [];
  if (groups.perf.length) sections.push(`#### Performance\n${groups.perf.join('\n')}`);
  if (groups.feat.length) sections.push(`#### Features\n${groups.feat.join('\n')}`);
  if (groups.fix.length) sections.push(`#### Fixes\n${groups.fix.join('\n')}`);
  if (groups.other.length) sections.push(`#### Other Changes\n${groups.other.join('\n')}`);
  return sections.join('\n\n');
}

function buildReleaseNotes({ releaseTag, previousTag, targetCpu, repoSlug, commits }) {
  const changelogBody = commits.length
    ? groupCommits(commits, repoSlug)
    : '- Maintenance rebuild with latest Raspberry Pi 4B Void Linux + Cage packaging.';

  const compareLine = previousTag
    ? `\n\n**Full Changelog**: https://github.com/${repoSlug}/compare/${previousTag}...${releaseTag}`
    : '';

  return `## ${releaseTag} — Raspberry Pi 4B (Void Linux + Cage)

Raspberry Pi 4B (\`${targetCpu}\` / \`aarch64\`) build of **EasyCLIProxyAPI** optimized for **Void Linux (glibc)** running in borderless kiosk mode under **Cage** + **seatd**.

### What's Changed

${changelogBody}${compareLine}

### Paste to Install (Void Linux RPi4B glibc)

\`\`\`sh
curl -fsSL https://github.com/${repoSlug}/releases/latest/download/install-void-rpi4.sh | sudo sh
\`\`\`

> Installs Void dependencies (\`cage\`, \`seatd\`, \`dbus\`, \`libwebkit2gtk41\`, \`gtk+3\`, \`libsoup3\`, \`mesa-dri\`, \`dejavu-fonts-ttf\`), enables \`dbus\`/\`seatd\` \`runit\` services, adds your user to \`_seatd\`/\`video\`/\`input\`/\`render\`, verifies SHA-256, and installs to \`/opt/proxy-gui\` + \`/usr/local/bin/proxy-gui-cage\`.
> If this is your first install, log out and back into your TTY once so new group memberships apply.

### Paste to Run (through Cage from TTY)

\`\`\`sh
proxy-gui-cage
\`\`\`

Software-rendering fallback (if needed for a specific display/driver):

\`\`\`sh
proxy-gui-cage --software
\`\`\`

### Highlights

- **Cage Kiosk Mode**: Borderless fullscreen (\`--kiosk\` / \`CPA_KIOSK=1\`), no GTK titlebar, no tray/close-prompt traps, \`cage -s\` VT switching preserved.
- **Void Linux + \`seatd\`**: Auto-creates \`XDG_RUNTIME_DIR\`, selects \`LIBSEAT_BACKEND=seatd\`, disables AT-SPI D-Bus overhead (\`NO_AT_BRIDGE=1\`, \`GTK_A11Y=none\`), and caps WebKit Skia painting threads for responsive input.
- **RPi4 Performance**: \`-C target-cpu=${targetCpu}\`, fat LTO, \`codegen-units=1\`, \`panic=abort\`, stripped binary, WebKitGTK DMA-BUF + native Wayland, smooth scrolling disabled, and guaranteed \`lite\` UI mode injected at DocumentStart.
- **Tip for 1440p / 4K monitors**: Appending \`video=HDMI-A-1:1920x1080@60\` to \`/boot/cmdline.txt\` reduces GPU pixel load by 44%+ on RPi4B.
`;
}

async function main() {
  const args = parseArgs(process.argv);
  const targetCpu = args.get('--target-cpu') || 'cortex-a72';
  const repoSlug = args.get('--repo') || process.env.GITHUB_REPOSITORY || '777amp/proxy-gui';
  const notesFile = args.get('--notes-file') || '';
  const explicitTag = (args.get('--tag') || '').trim();

  const appVersion = await readAppVersion();
  const rawTags = git(['tag', '--list', 'v*-rpi4*', '--sort=-v:refname']);
  const existingTags = rawTags ? rawTags.split(/\r?\n/).filter(Boolean) : [];

  const releaseTag = explicitTag || computeNextRpi4Tag(appVersion, existingTags);
  const previousTag = findPreviousRpi4Tag(existingTags, releaseTag);
  const stem = `EasyCLIProxyAPI-${releaseTag}-Linux-aarch64-${targetCpu}`;

  const range = previousTag ? `${previousTag}..HEAD` : 'HEAD';
  const logOutput = git(['log', range, '--no-merges', '--pretty=format:%H%x1f%h%x1f%s', '-n', '50']);
  const commits = logOutput
    ? logOutput.split(/\r?\n/).filter(Boolean).map((line) => {
      const [fullHash, shortHash, subject] = line.split('\x1f');
      return { fullHash, shortHash, subject };
    })
    : [];

  const notes = buildReleaseNotes({ releaseTag, previousTag, targetCpu, repoSlug, commits });

  if (notesFile) {
    writeFileSync(notesFile, notes, 'utf8');
  }

  const githubOutput = process.env.GITHUB_OUTPUT;
  if (githubOutput) {
    appendFileSync(
      githubOutput,
      `version=${appVersion}\nrelease_tag=${releaseTag}\nprevious_tag=${previousTag}\nstem=${stem}\n`,
      'utf8',
    );
  } else {
    console.log(JSON.stringify({ appVersion, releaseTag, previousTag, stem, commitCount: commits.length }, null, 2));
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
