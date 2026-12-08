const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const PROJECT_ROOT = path.resolve(__dirname, '..');
// 版本号取自仓库当前值，升版本时不用改测试
const RELEASE = require('../website/version.json');
const VERSION = RELEASE.version;
const BUILD = String(RELEASE.buildNumber);
const TAG = `v${VERSION}`;

async function createReleaseFixture(t) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'nextype-release-test-'));
    const binDir = path.join(root, 'bin');
    const version = VERSION;
    const sourceCommit = 'd'.repeat(40);
    const previousCommit = 'e'.repeat(40);
    const macDmg = path.join(root, `Nextype_${version}_aarch64.dmg`);
    const windowsInstaller = path.join(root, `Nextype_${version}_x64-setup.exe`);
    const androidApk = path.join(root, 'app-release.apk');
    const iosIpa = path.join(root, 'NextypeApp.ipa');
    const windowsAttestation = `${windowsInstaller}.attestation.json`;
    const windowsAttestationSignature = `${windowsAttestation}.sig`;
    const windowsAttestationPublicKey = path.join(root, 'windows-attestation-public.pem');
    const macPlist = path.join(root, 'Mac-Info.plist');
    const ghLog = path.join(root, 'gh.log');
    const ghState = path.join(root, 'gh-latest');
    const ghReleaseCreated = path.join(root, 'gh-release-created');
    const ghPublishFailureMarker = path.join(root, 'gh-publish-failed-once');
    const gitStatusMarker = path.join(root, 'git-status-checked');
    const gitLog = path.join(root, 'git.log');
    const tagLookupMarker = path.join(root, 'tag-lookup-after-create');
    await fsp.mkdir(binDir, { recursive: true });
    await fsp.writeFile(macDmg, 'dmg', 'utf8');
    await fsp.writeFile(windowsInstaller, 'MZ fake signed installer', 'utf8');
    await fsp.writeFile(androidApk, 'apk', 'utf8');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.nextype.app</string><key>CFBundleShortVersionString</key><string>${version}</string><key>CFBundleVersion</key><string>${BUILD}</string><key>NextypeSourceCommit</key><string>${sourceCommit}</string></dict></plist>
`;
    await fsp.writeFile(macPlist, plist, 'utf8');
    const iosRoot = path.join(root, 'ios-fixture');
    const iosApp = path.join(iosRoot, 'Payload', 'NextypeApp.app');
    await fsp.mkdir(iosApp, { recursive: true });
    await fsp.writeFile(path.join(iosApp, 'Info.plist'), plist, 'utf8');
    await fsp.writeFile(path.join(iosApp, 'embedded.mobileprovision'), 'signed fixture profile', 'utf8');
    const zipResult = spawnSync('zip', ['-qry', iosIpa, 'Payload'], { cwd: iosRoot, encoding: 'utf8' });
    assert.equal(zipResult.status, 0, zipResult.stderr);

    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
    const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });
    const windowsAttestationPublicKeySha256 = crypto.createHash('sha256').update(publicKeyDer).digest('hex');
    await fsp.writeFile(windowsAttestationPublicKey, publicKeyPem);
    const windowsHash = crypto.createHash('sha256').update(await fsp.readFile(windowsInstaller)).digest('hex');
    const attestationBytes = Buffer.from(JSON.stringify({
        platform: 'windows',
        version,
        productName: '落笔 Nextype',
        fileName: path.basename(windowsInstaller),
        sha256: windowsHash,
        signatureStatus: 'Valid',
        signer: 'CN=Nextype Release',
        signerThumbprint: 'A'.repeat(40),
        sourceCommit,
        timestamp: {
            type: 'RFC3161',
            certificateSubject: 'CN=Fixture Timestamp Authority',
            certificateThumbprint: 'B'.repeat(40),
            certificateSerialNumber: '0123456789ABCDEF',
            notBeforeUtc: '2025-01-01T00:00:00.000Z',
            notAfterUtc: '2035-01-01T00:00:00.000Z'
        }
    }), 'utf8');
    await fsp.writeFile(windowsAttestation, attestationBytes);
    await fsp.writeFile(
        windowsAttestationSignature,
        crypto.sign('sha256', attestationBytes, {
            key: privateKey,
            padding: crypto.constants.RSA_PKCS1_PADDING
        })
    );

    await fsp.writeFile(path.join(binDir, 'node'), `#!/bin/sh
exec "$REAL_NODE" "$@"
`, { mode: 0o755 });

    await fsp.writeFile(path.join(binDir, 'git'), `#!/bin/sh
printf '%s|existing=%s|created=%s\n' "$*" "\${FAKE_EXISTING_TAG_COMMIT:-}" "$(test -s "$GH_RELEASE_CREATED" && printf yes || printf no)" >> "$GIT_LOG"
case "$1" in
  status)
    if [ "\${FAKE_GIT_DIRTY:-false}" = "true" ]; then
      printf '%s\n' ' M fixture'
    elif [ "\${FAKE_GIT_DIRTY_AFTER_FIRST:-false}" = "true" ]; then
      if [ -e "$GIT_STATUS_MARKER" ]; then printf '%s\n' ' M changed-during-validation'; else : > "$GIT_STATUS_MARKER"; fi
    fi
    ;;
  branch)
    printf '%s\n' 'main'
    ;;
  fetch)
    exit 0
    ;;
  ls-remote)
    case "$*" in
      *v1.0.2*) printf '%s\\trefs/tags/v1.0.2\\n' "$FAKE_PREVIOUS_COMMIT" ;;
      *)
        tag_commit="\${FAKE_EXISTING_TAG_COMMIT:-}"
        # 与 GitHub 的真实行为一致：Draft 不创建 tag，公开后 tag 才出现。
        if [ -z "$tag_commit" ] && [ -e "$TAG_LOOKUP_MARKER" ]; then
          if [ "\${FAKE_MOVE_TAG_AFTER_CREATE:-false}" = "true" ]; then
            tag_commit="\${FAKE_MOVED_TAG_COMMIT:-cccccccccccccccccccccccccccccccccccccccc}"
          else
            tag_commit="$FAKE_SOURCE_COMMIT"
          fi
        fi
        if [ -n "$tag_commit" ]; then printf '%s\\trefs/tags/${TAG}\\n' "$tag_commit"; fi
        ;;
    esac
    ;;
  rev-parse)
    case "$2" in
      HEAD|refs/remotes/origin/main) printf '%s\n' "$FAKE_SOURCE_COMMIT" ;;
      v1.0.2*) printf '%s\n' "$FAKE_PREVIOUS_COMMIT" ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

    await fsp.writeFile(path.join(binDir, 'gh'), `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
if [ "$1 $2" = "release view" ]; then
  if [ -n "\${GH_VIEW_STATUS:-}" ]; then exit "$GH_VIEW_STATUS"; fi
  if [ -s "$GH_RELEASE_CREATED" ]; then
    case "$*" in
      *targetCommitish*) printf 'true\\t%s\\n' "\${FAKE_DRAFT_TARGET:-$FAKE_SOURCE_COMMIT}" ;;
    esac
    exit 0
  fi
  exit 1
fi
if [ "$1 $2" = "release delete" ]; then
  if [ "\${GH_FAIL_DELETE:-0}" = "1" ]; then exit 45; fi
  rm -f "$GH_RELEASE_CREATED"
  exit 0
fi
if [ "$1 $2" = "release create" ] && [ "\${GH_FAIL_CREATE:-0}" = "1" ]; then
  exit 42
fi
if [ "$1 $2" = "release create" ]; then
  printf '%s\\n' 'created' > "$GH_RELEASE_CREATED"
  if [ "\${GH_FAIL_CREATE_AFTER_CREATE:-0}" = "1" ]; then exit 44; fi
fi
if [ "$1" = "api" ]; then
  case "$*" in
    *actions/workflows/ci.yml/runs*)
      if [ -n "\${GH_WORKFLOW_RUNS:-}" ]; then
        printf '%b' "$GH_WORKFLOW_RUNS"
      else
        printf '501\\t%s\\tmain\\tpush\\tcompleted\\tsuccess\\t.github/workflows/ci.yml\\n' "$FAKE_SOURCE_COMMIT"
      fi
      ;;
    *git/ref/tags/${TAG}*)
      # 与 GitHub 的真实行为一致：Draft 阶段没有 tag，查询返回 404。
      if [ ! -e "$TAG_LOOKUP_MARKER" ]; then exit 1; fi
      printf 'commit\\t%s\\n' "$FAKE_SOURCE_COMMIT"
      ;;
    *git/ref/tags/v1.0.2*)
      printf 'commit\\t%s\\n' "$FAKE_PREVIOUS_COMMIT"
      ;;
    *releases/latest*)
      if [ -s "$GH_STATE" ]; then cat "$GH_STATE"; else printf '%s\\n' 'v1.0.2'; fi
      ;;
  esac
fi
if [ "$1 $2 $3" = "release edit ${TAG}" ] && [ "\${GH_FAIL_PUBLISH:-0}" = "1" ] && [ ! -e "$GH_PUBLISH_FAILURE_MARKER" ]; then
  : > "$GH_PUBLISH_FAILURE_MARKER"
  exit 43
fi
if [ "$1 $2" = "release edit" ]; then
  for argument in "$@"; do
    if [ "$argument" = '--latest' ]; then printf '%s\\n' "$3" > "$GH_STATE"; fi
    if [ "$3" = "${TAG}" ] && [ "$argument" = '--draft=false' ]; then : > "$TAG_LOOKUP_MARKER"; fi
  done
fi
exit 0
`, { mode: 0o755 });

    await fsp.writeFile(path.join(binDir, 'hdiutil'), `#!/bin/sh
if [ "$1" = "attach" ]; then
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-mountpoint" ]; then
      shift
      mount_point="$1"
      break
    fi
    shift
  done
  mkdir -p "$mount_point/Nextype.app/Contents"
  cp "$FAKE_MAC_PLIST" "$mount_point/Nextype.app/Contents/Info.plist"
fi
exit 0
`, { mode: 0o755 });
    for (const command of ['spctl', 'xcrun']) {
        await fsp.writeFile(path.join(binDir, command), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    await fsp.writeFile(path.join(binDir, 'codesign'), `#!/bin/sh
if [ "$1" = "-dv" ]; then
  app=""
  for argument in "$@"; do app="$argument"; done
  case "$app" in
    *nextype-apple-ios*) authority='Apple Distribution: Nextype' ;;
    *) authority='Developer ID Application: Nextype' ;;
  esac
  printf 'Authority=%s\nTeamIdentifier=%s\n' "$authority" "\${CODESIGN_TEAM_ID:-TEAMID1234}" >&2
fi
exit 0
`, { mode: 0o755 });
    await fsp.writeFile(path.join(binDir, 'apksigner'), `#!/bin/sh
printf 'Verified using v2 scheme (APK Signature Scheme v2): %s\n' "\${APK_MODERN_SIGNATURE:-true}"
printf 'Signer #1 certificate SHA-256 digest: %s\n' "\${APK_CERT_SHA256:-${'b'.repeat(64)}}"
exit 0
`, { mode: 0o755 });
    await fsp.writeFile(path.join(binDir, 'security'), `#!/bin/sh
output=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then shift; output="$1"; fi
  shift
done
printf '%s\\n' 'fixture profile' > "$output"
`, { mode: 0o755 });
    await fsp.writeFile(path.join(binDir, 'plutil'), `#!/bin/sh
if [ "$1" = '-convert' ]; then
  printf '{"CFBundleIdentifier":"com.nextype.app","CFBundleShortVersionString":"${version}","CFBundleVersion":"${BUILD}","NextypeSourceCommit":"${sourceCommit}"}\\n'
  exit 0
fi
if [ "$1" = '-extract' ]; then
  case "$2" in
    ExpirationDate) printf '%s\\n' '2035-01-01T00:00:00.000Z' ;;
    TeamIdentifier) printf '%s\\n' '["TEAMID1234"]' ;;
    Entitlements) printf '%s\\n' '{"application-identifier":"TEAMID1234.com.nextype.app","com.apple.developer.team-identifier":"TEAMID1234","get-task-allow":false}' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
if [ "$1" = '-type' ]; then exit 1; fi
exit 1
`, { mode: 0o755 });
    await fsp.writeFile(path.join(binDir, 'aapt'), `#!/bin/sh
if [ "$2" = 'badging' ]; then
  printf "package: name='com.nextype.app' versionCode='%s' versionName='%s'\\n" "\${APK_BUILD:-${BUILD}}" "\${APK_VERSION:-${version}}"
else
  printf '    E: meta-data\\n'
  printf '      A: android:name(0x01010003)="com.nextype.sourceCommit" (Raw: "com.nextype.sourceCommit")\\n'
  printf '      A: android:value(0x01010024)="%s" (Raw: "%s")\\n' "\${APK_SOURCE_COMMIT:-$FAKE_SOURCE_COMMIT}" "\${APK_SOURCE_COMMIT:-$FAKE_SOURCE_COMMIT}"
fi
`, { mode: 0o755 });

    t.after(async () => {
        await fsp.rm(root, { recursive: true, force: true });
    });

    return {
        root,
        binDir,
        version,
        macDmg,
        windowsInstaller,
        windowsAttestation,
        windowsAttestationSignature,
        windowsAttestationPublicKey,
        windowsAttestationPublicKeySha256,
        androidApk,
        iosIpa,
        macPlist,
        ghLog,
        ghState,
        ghPublishFailureMarker,
        ghReleaseCreated,
        gitStatusMarker,
        gitLog,
        tagLookupMarker,
        previousCommit,
        sourceCommit
    };
}

function runRelease(fixture, extraEnv = {}) {
    return spawnSync('bash', [path.join(PROJECT_ROOT, 'release.sh')], {
        cwd: PROJECT_ROOT,
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: `${fixture.binDir}:${process.env.PATH}`,
            REAL_NODE: process.execPath,
            FAKE_SOURCE_COMMIT: fixture.sourceCommit,
            FAKE_PREVIOUS_COMMIT: fixture.previousCommit,
            GH_LOG: fixture.ghLog,
            GH_STATE: fixture.ghState,
            GH_RELEASE_CREATED: fixture.ghReleaseCreated,
            GH_PUBLISH_FAILURE_MARKER: fixture.ghPublishFailureMarker,
            GIT_STATUS_MARKER: fixture.gitStatusMarker,
            GIT_LOG: fixture.gitLog,
            TAG_LOOKUP_MARKER: fixture.tagLookupMarker,
            NEXTYPE_REPO: 'example/nextype',
            NEXTYPE_MAC_DMG: fixture.macDmg,
            NEXTYPE_ANDROID_APK: fixture.androidApk,
            NEXTYPE_AAPT: path.join(fixture.binDir, 'aapt'),
            NEXTYPE_APKSIGNER: path.join(fixture.binDir, 'apksigner'),
            NEXTYPE_APPLE_TEAM_ID: 'TEAMID1234',
            NEXTYPE_ANDROID_CERT_SHA256: 'b'.repeat(64),
            NEXTYPE_RELEASE_COMMIT: fixture.sourceCommit,
            NEXTYPE_V1_SUNSET_DATE: '2027-01-15',
            FAKE_MAC_PLIST: fixture.macPlist,
            TMPDIR: fixture.root,
            ...extraEnv
        }
    });
}

test('release creates a versioned release before atomically switching latest', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture);

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.includes('actions/workflows/ci.yml/runs')), true);
    assert.equal(commands.some(line => line.startsWith(`release view ${TAG} `)), true);
    const createIndex = commands.findIndex((line) => line.startsWith(`release create ${TAG} `));
    const latestIndex = commands.findIndex((line) => line.startsWith(`release edit ${TAG} `));
    assert.notEqual(createIndex, -1);
    assert.notEqual(latestIndex, -1);
    assert.ok(createIndex < latestIndex, commands.join('\n'));
    assert.equal(commands.some((line) => line.includes('release delete')), false);
    assert.match(commands[createIndex], /--target [0-9a-f]{40}/);
    assert.equal(commands[latestIndex].includes('--latest'), true);
});

test('release check validates every artifact without touching GitHub', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { NEXTYPE_RELEASE_CHECK_ONLY: 'true' });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /发布产物校验通过/);
    assert.equal(fs.existsSync(fixture.ghLog), false);
});

test('release refuses to publish from a dirty worktree by default', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { FAKE_GIT_DIRTY: 'true' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /工作区存在未提交改动/);
    assert.equal(fs.existsSync(fixture.ghLog), false);
});

test('release requires the latest main push workflow run for the exact commit to pass', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, {
        GH_WORKFLOW_RUNS: [
            `501\t${fixture.sourceCommit}\tmain\tpush\tcompleted\tsuccess\t.github/workflows/ci.yml`,
            `601\t${fixture.sourceCommit}\tmain\tpush\tcompleted\tfailure\t.github/workflows/ci.yml`,
            ''
        ].join('\n')
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /缺少该 main 提交最新且成功的 GitHub Actions push CI/);
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.startsWith('release create ')), false);
});

test('release does not accept a successful pull-request workflow as main push CI', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, {
        GH_WORKFLOW_RUNS: `701\t${fixture.sourceCommit}\tfeature/release\tpull_request\tcompleted\tsuccess\t.github/workflows/ci.yml\n`
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /GitHub Actions push CI/);
});

test('release failure never deletes or switches the existing latest release', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { GH_FAIL_CREATE: '1' });

    assert.notEqual(result.status, 0);
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some((line) => line.includes('release delete')), false);
    assert.equal(commands.some((line) => line.startsWith('release edit')), false);
});

test('release reconciles a draft that was remotely created despite a failed command', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { GH_FAIL_CREATE_AFTER_CREATE: '1' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /核对远端是否已实际创建/);
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    // Draft 从未公开，latest 没有被动过，不需要也不应该执行任何 release edit
    assert.equal(commands.some(line => line.startsWith('release edit ')), false);
    assert.equal(commands.includes(`release delete ${TAG} --repo example/nextype --yes`), true);
    assert.match(result.stderr, /已删除未公开的不完整 Draft/);
    assert.doesNotMatch(result.stderr, /自动回滚失败/);
    await assert.rejects(fsp.access(fixture.ghReleaseCreated));
});

test('release asks for manual cleanup when the incomplete draft cannot be deleted', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { GH_FAIL_CREATE_AFTER_CREATE: '1', GH_FAIL_DELETE: '1' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /未能删除不完整的 Draft/);
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.startsWith('release edit ')), false);
});

test('release restores the previous latest when publication fails after draft creation', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { GH_FAIL_PUBLISH: '1' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /立即恢复上一版 v1\.0\.2/);
    assert.equal((await fsp.readFile(fixture.ghState, 'utf8')).trim(), 'v1.0.2');
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.includes(`release edit ${TAG}`) && line.includes('--draft=true')), true);
    assert.equal(commands.some(line => line.includes('release edit v1.0.2') && line.includes('--latest')), true);
});

test('release verifies the previous tag before restoring latest after a final tag move', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { FAKE_MOVE_TAG_AFTER_CREATE: 'true' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /新版本公开或 latest 校验失败/);
    assert.doesNotMatch(result.stderr, /受保护的自动恢复未完成/);
    assert.equal((await fsp.readFile(fixture.ghState, 'utf8')).trim(), 'v1.0.2');
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.includes(`release edit ${TAG}`) && line.includes('--draft=true')), true);
    assert.equal(commands.some(line => line.includes('release edit v1.0.2') && line.includes('--latest')), true);
    assert.equal(commands.at(-1), 'api repos/example/nextype/releases/latest --jq .tag_name');
});

test('release refuses to publish a draft whose target differs from the release commit', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { FAKE_DRAFT_TARGET: 'c'.repeat(40) });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Draft 的状态或目标提交与发布提交不一致/);
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.includes(`release edit ${TAG}`) && line.includes('--draft=false')), false);
});

test('release refuses to overwrite an existing versioned release', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { GH_VIEW_STATUS: '0' });

    assert.notEqual(result.status, 0);
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.includes('actions/workflows/ci.yml/runs')), true);
    assert.equal(commands.filter(line => line.startsWith(`release view ${TAG} `)).length, 1);
    assert.equal(commands.some(line => line.startsWith('release create ')), false);
});

test('release refuses to reuse a pre-existing remote tag', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { FAKE_EXISTING_TAG_COMMIT: 'c'.repeat(40) });

    assert.notEqual(
        result.status,
        0,
        `${result.stderr}\n${result.stdout}\n${await fsp.readFile(fixture.gitLog, 'utf8')}`
    );
    assert.ok(result.stderr.includes(`远端 tag ${TAG} 已存在`), result.stderr);
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.startsWith('release create ')), false);
});

test('release rechecks a clean synchronized main immediately before remote writes', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { FAKE_GIT_DIRTY_AFTER_FIRST: 'true' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /产物验证期间源码或 origin\/main 已变化/);
    const commands = (await fsp.readFile(fixture.ghLog, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.startsWith('release create ')), false);
});

test('release rejects an APK whose embedded version differs from the four-end release', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { APK_VERSION: '1.9.9', NEXTYPE_RELEASE_CHECK_ONLY: 'true' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Android APK 版本不匹配/);
    assert.equal(fs.existsSync(fixture.ghLog), false);
});

test('release rejects an APK whose embedded build number differs', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, { APK_BUILD: '19999', NEXTYPE_RELEASE_CHECK_ONLY: 'true' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Android APK 构建号不匹配/);
    assert.equal(fs.existsSync(fixture.ghLog), false);
});

test('release rejects an APK signed only with the legacy v1 scheme', async (t) => {
    const fixture = await createReleaseFixture(t);
    const result = runRelease(fixture, {
        APK_MODERN_SIGNATURE: 'false',
        NEXTYPE_RELEASE_CHECK_ONLY: 'true'
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /APK Signature Scheme v2/);
    assert.equal(fs.existsSync(fixture.ghLog), false);
});

test('release rejects artifacts signed by an unexpected publisher', async (t) => {
    const fixture = await createReleaseFixture(t);
    const androidResult = runRelease(fixture, {
        APK_CERT_SHA256: 'c'.repeat(64),
        NEXTYPE_RELEASE_CHECK_ONLY: 'true'
    });
    assert.notEqual(androidResult.status, 0);
    assert.match(androidResult.stderr, /Android APK 签名证书/);

    const appleResult = runRelease(fixture, {
        CODESIGN_TEAM_ID: 'OTHERID999',
        NEXTYPE_RELEASE_CHECK_ONLY: 'true'
    });
    assert.notEqual(appleResult.status, 0);
    assert.match(appleResult.stderr, /macOS Team ID/);
});

test('Windows signing verifier works with Windows PowerShell 5.1 output encoding', () => {
    const script = fs.readFileSync(
        path.join(PROJECT_ROOT, 'scripts', 'verify-windows-release.ps1'),
        'utf8'
    );
    assert.match(script, /Get-AuthenticodeSignature/);
    assert.match(script, /ExpectedSignerThumbprint/);
    assert.match(script, /System\.Text\.UTF8Encoding\(\$false\)/);
    assert.doesNotMatch(script, /utf8NoBOM/i);
});

test('relay deployment has staging, locked install, health check, and rollback contracts', () => {
    const scriptPath = path.join(PROJECT_ROOT, 'relay-server', 'deploy.sh');
    const script = fs.readFileSync(scriptPath, 'utf8');

    assert.match(script, /protocol\.js/);
    assert.match(script, /package-lock\.json/);
    assert.match(script, /node --check/);
    assert.match(script, /npm ci/);
    assert.match(script, /staging/i);
    assert.match(script, /rollback/i);
    assert.match(script, /health/i);
    assert.match(script, /\/healthz/);
    assert.match(script, /NEXTYPE_SSH_TARGET/);
    assert.doesNotMatch(script, /SSH_KEY:-\$HOME\/\.ssh\/nextype\.pem/);
    assert.doesNotMatch(script, /StrictHostKeyChecking=no/);
    assert.equal(spawnSync('bash', ['-n', scriptPath]).status, 0);
});

test('all distributable components use the same release version', () => {
    const result = spawnSync('node', ['scripts/version-contract.js', 'check', VERSION], {
        cwd: PROJECT_ROOT,
        encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('Android build pins and validates the Gradle distribution', () => {
    const wrapper = fs.readFileSync(
        path.join(PROJECT_ROOT, 'NextypeAndroid', 'gradle', 'wrapper', 'gradle-wrapper.properties'),
        'utf8'
    );
    const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    assert.match(wrapper, /gradle-8\.9-bin\.zip/);
    assert.match(
        wrapper,
        /distributionSha256Sum=d725d707bfabd4dfdc958c624003b3c80accc03f7037b5122c4b1d0ef15cecab/
    );
    assert.match(workflow, /gradle\/actions\/wrapper-validation@v6/);
});

test('iOS pairing policy tests compile every required source in CI', () => {
    const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const compileCommand = workflow.split('\n').find(line => line.includes('RelaySecurityTests.swift')) || '';

    assert.match(compileCommand, /RelaySecurity\.swift/);
    assert.match(compileCommand, /PairingTransaction\.swift/);
    assert.match(compileCommand, /RelaySecurityTests\.swift/);
});

test('version updater changes project versions without rewriting dependency versions', async (t) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'nextype-version-test-'));
    const files = [
        'scripts/version-contract.js',
        'NextypeMac/package.json',
        'NextypeMac/package-lock.json',
        'NextypeMac/src-tauri/tauri.conf.json',
        'NextypeMac/src-tauri/Cargo.toml',
        'NextypeMac/src-tauri/Cargo.lock',
        'NextypeMac/src-tauri/src/utils/config.rs',
        'NextypeWindows/package.json',
        'NextypeWindows/package-lock.json',
        'NextypeWindows/src-tauri/tauri.conf.json',
        'NextypeWindows/src-tauri/Cargo.toml',
        'NextypeWindows/src-tauri/Cargo.lock',
        'NextypeWindows/src-tauri/src/utils/config.rs',
        'NextypeAndroid/app/build.gradle.kts',
        'NextypeApp/NextypeApp.xcodeproj/project.pbxproj',
        'relay-server/package.json',
        'relay-server/package-lock.json',
        'website/version.json'
    ];
    for (const relativePath of files) {
        const destination = path.join(root, relativePath);
        await fsp.mkdir(path.dirname(destination), { recursive: true });
        await fsp.copyFile(path.join(PROJECT_ROOT, relativePath), destination);
    }
    t.after(async () => fsp.rm(root, { recursive: true, force: true }));

    const update = spawnSync('node', ['scripts/version-contract.js', 'set', '2.1.0'], {
        cwd: root,
        encoding: 'utf8'
    });
    assert.equal(update.status, 0, update.stderr || update.stdout);
    const check = spawnSync('node', ['scripts/version-contract.js', 'check', '2.1.0'], {
        cwd: root,
        encoding: 'utf8'
    });
    assert.equal(check.status, 0, check.stderr || check.stdout);

    const macLock = JSON.parse(await fsp.readFile(path.join(root, 'NextypeMac/package-lock.json'), 'utf8'));
    assert.equal(macLock.version, '2.1.0');
    assert.equal(macLock.packages[''].version, '2.1.0');
    assert.equal(macLock.packages['node_modules/@tauri-apps/cli'].version, '2.10.0');
    assert.match(
        await fsp.readFile(path.join(root, 'NextypeMac/src-tauri/Cargo.lock'), 'utf8'),
        /name = "nextype-tauri"\nversion = "2\.1\.0"/
    );
    assert.match(
        await fsp.readFile(path.join(root, 'NextypeWindows/src-tauri/Cargo.lock'), 'utf8'),
        /name = "nextype-windows"\nversion = "2\.1\.0"/
    );

    const androidPath = path.join(root, 'NextypeAndroid/app/build.gradle.kts');
    const invalidAndroid = (await fsp.readFile(androidPath, 'utf8')).replace(
        'versionName = "2.1.0"',
        'versionName = "invalid"'
    );
    await fsp.writeFile(androidPath, invalidAndroid, 'utf8');
    const failedUpdate = spawnSync('node', ['scripts/version-contract.js', 'set', '2.2.0'], {
        cwd: root,
        encoding: 'utf8'
    });
    assert.notEqual(failedUpdate.status, 0);
    assert.equal(JSON.parse(await fsp.readFile(path.join(root, 'NextypeMac/package.json'), 'utf8')).version, '2.1.0');
    assert.equal(await fsp.readFile(androidPath, 'utf8'), invalidAndroid);
});

test('desktop webviews reject unsafe DOM sinks and remote scripts', () => {
    const htmlFiles = [
        'NextypeMac/src/index.html',
        'NextypeMac/src/preferences.html',
        'NextypeMac/src/logs.html',
        'NextypeMac/src/onboarding.html',
        'NextypeWindows/src/index.html',
        'NextypeWindows/src/preferences.html',
        'NextypeWindows/src/logs.html',
        'NextypeWindows/src/onboarding.html'
    ];
    for (const relativePath of htmlFiles) {
        const fullPath = path.join(PROJECT_ROOT, relativePath);
        const source = fs.readFileSync(fullPath, 'utf8');
        assert.doesNotMatch(source, /\binnerHTML\s*=/, relativePath);
        assert.doesNotMatch(source, /<[^>]+\son[a-z]+\s*=/i, relativePath);
        assert.doesNotMatch(source, /<script[^>]+src=["']https?:\/\//i, relativePath);
        assert.doesNotMatch(source, /<script(?![^>]*\bsrc=)\b/i, `${relativePath} contains inline <script>`);

        for (const match of source.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
            const target = path.resolve(path.dirname(fullPath), match[1]);
            assert.equal(fs.existsSync(target), true, `${relativePath} references missing script ${match[1]}`);
        }
        for (const match of source.matchAll(/<link[^>]+href=["']([^"']+)["']/gi)) {
            const target = path.resolve(path.dirname(fullPath), match[1]);
            assert.equal(fs.existsSync(target), true, `${relativePath} references missing stylesheet ${match[1]}`);
        }
    }

    for (const relativePath of [
        'NextypeWindows/src/index.html',
        'NextypeWindows/src/preferences.html',
        'NextypeWindows/src/logs.html',
        'NextypeWindows/src/onboarding.html'
    ]) {
        const source = fs.readFileSync(path.join(PROJECT_ROOT, relativePath), 'utf8');
        assert.doesNotMatch(source, /<style\b/i, `${relativePath} contains inline <style> that causes Tauri hash injection to disable style attributes`);
    }

    const scriptFiles = [
        'NextypeMac/src/index.js',
        'NextypeMac/src/preferences-error.js',
        'NextypeMac/src/preferences.js',
        'NextypeMac/src/logs.js',
        'NextypeMac/src/onboarding.js',
        'NextypeWindows/src/index.js',
        'NextypeWindows/src/preferences-error.js',
        'NextypeWindows/src/preferences.js',
        'NextypeWindows/src/logs.js',
        'NextypeWindows/src/onboarding.js'
    ];
    for (const relativePath of scriptFiles) {
        const source = fs.readFileSync(path.join(PROJECT_ROOT, relativePath), 'utf8');
        assert.doesNotMatch(source, /\binnerHTML\s*=/, relativePath);
    }

    // NextypeMac/CLAUDE.md 硬性规定：macOS WKWebView 下 CSP 必须保持 null，否则内联 style 属性会被阻断导致 UI 崩溃
    const macConfig = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'NextypeMac/src-tauri/tauri.conf.json'), 'utf8'));
    assert.equal(macConfig.app.security.freezePrototype, true);
    assert.equal(macConfig.app.security.csp, null);

    const winConfig = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'NextypeWindows/src-tauri/tauri.conf.json'), 'utf8'));
    assert.equal(winConfig.app.security.freezePrototype, true);
    assert.match(winConfig.app.security.csp, /default-src 'self'/);
    assert.match(winConfig.app.security.csp, /object-src 'none'/);
    const scriptDirective = winConfig.app.security.csp
        .split(';')
        .map(part => part.trim())
        .find(part => part.startsWith('script-src '));
    assert.ok(scriptDirective, 'Windows CSP must define script-src');
    assert.equal(scriptDirective.includes("'unsafe-inline'"), false, 'Windows script-src must not allow unsafe-inline');
});

test('website deployment uses release staging, atomic activation, health check, and rollback', () => {
    const scriptPath = path.join(PROJECT_ROOT, 'website', 'deploy.sh');
    const script = fs.readFileSync(scriptPath, 'utf8');

    assert.match(script, /releases/i);
    assert.match(script, /staging/i);
    assert.match(script, /rollback/i);
    assert.match(script, /health/i);
    assert.match(script, /ln -s/);
    assert.match(script, /NEXTYPE_SSH_TARGET/);
    assert.doesNotMatch(script, /SSH_KEY:-\$HOME\/\.ssh\/nextype\.pem/);
    assert.equal(spawnSync('bash', ['-n', scriptPath]).status, 0);
});

test('website offers Mac, Windows and Android downloads and points iOS to a source build', () => {
    const html = fs.readFileSync(path.join(PROJECT_ROOT, 'website', 'index.html'), 'utf8');
    const release = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'website', 'version.json'), 'utf8'));
    const appStore = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'website', 'app-store.json'), 'utf8'));

    for (const platform of ['Mac', 'Windows', 'iPhone', 'Android']) {
        assert.match(html, new RegExp(`<span class="dl-platform">${platform}</span>`));
    }
    assert.doesNotMatch(html, /敬请期待/);
    assert.match(html, /data-nextype-app-store="pending"/);
    assert.match(html, /href="https:\/\/github\.com\/bi-boo\/luobi-nextype\/tree\/main\/NextypeApp"/);
    assert.doesNotMatch(html, /tree\/main\/NextypeWindows/);
    assert.match(html, /releases\/latest" class="dl-btn">\s*<svg[^>]*>.*<\/svg>\s*<span class="dl-platform">Windows<\/span>/);
    assert.equal(appStore.appStoreUrl, '');
    assert.match(release.version, /^\d+\.\d+\.\d+$/);
    assert.equal(release.minVersion, '2.0.0');
    assert.equal(release.downloadUrl, 'https://github.com/bi-boo/luobi-nextype/releases/latest');
});
