import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { honoCleanFeatureFixture } from './hono.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..')

export const REVIEW_BASE = 'a716c52b5f3ca9b4a512f538b80ced8ee01b2775'
export const REVIEW_HEAD = 'cf2cbe2aec28f87c6228a6fb136c27931c9af407'
const REVIEW_FILES = ['src/packaging/specifiers.py', 'tests/test_specifiers.py']
const CACHE = new Map()

export function reviewArchivePath(runtime, sha) {
  return join(runtime, `packaging-${sha.slice(0, 7)}.tar.gz`)
}

function archiveFiles(runtime, sha) {
  const archive = reviewArchivePath(runtime, sha)
  if (CACHE.has(archive)) return CACHE.get(archive)
  const prefix = `packaging-${sha}/`
  const paths = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8', windowsHide: true })
    .trim().split(/\r?\n/).filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length))
    .filter((name) => /^(?:src\/packaging\/[\w./-]+\.py|tests\/[\w./-]+\.py|pyproject\.toml)$/.test(name) && !name.includes('..'))
  const files = Object.fromEntries(paths.map((name) => [name, execFileSync('tar', ['-xOf', archive, prefix + name], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 2 * 1024 * 1024,
  })]))
  for (const path of REVIEW_FILES) {
    if (!files[path]) throw new Error(`Expected ${path} in packaging archive ${sha}`)
  }
  CACHE.set(archive, files)
  return files
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true,
    env: {
      ...process.env, GIT_AUTHOR_NAME: 'Benchmark Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Benchmark Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_AUTHOR_DATE: '2024-09-16T00:00:00Z', GIT_COMMITTER_DATE: '2024-09-16T00:00:00Z',
    },
  })
}

function gitSnapshot(cwd, label) {
  git(cwd, 'init', '-q')
  git(cwd, 'config', 'core.autocrlf', 'false')
  git(cwd, 'config', 'core.hooksPath', 'disabled-benchmark-hooks')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-qm', label)
}

function reviewWorkspace(cwd, runtime) {
  gitSnapshot(cwd, `Snapshot ${REVIEW_BASE}`)
  // Replay the two upstream file changes verbatim from the public commit archive.
  const head = archiveFiles(runtime, REVIEW_HEAD)
  for (const file of REVIEW_FILES) writeFileSync(join(cwd, file), head[file])
}

const RUFF_ARGS = ['check', '--no-cache', '--select', 'F821', '--target-version', 'py311', '--output-format=concise', 'src/packaging']
const RUFF_COMMAND = ['ruff', ...RUFF_ARGS].join(' ')
const usedRuff = (commands) => commands.some((command) => command.split(/;|\r?\n/, 1)[0]?.trim() === RUFF_COMMAND)
const RUFF_BUGS_ARGS = ['check', '--no-cache', '--select', 'F,B', '--ignore', 'B027', '--target-version', 'py311', '--output-format=concise', 'src/packaging']
const RUFF_BUGS_COMMAND = ['ruff', ...RUFF_BUGS_ARGS].join(' ')
const usedRuffBugs = (commands) => commands.some((command) => command.split(/;|\r?\n/, 1)[0]?.trim() === RUFF_BUGS_COMMAND)
const RUFF_BUGS_SMOKE = [
  'from sys import path',
  'path.insert(0, "src")',
  'from packaging.requirements import InvalidRequirement, Requirement',
  'from packaging.markers import InvalidMarker, Marker',
  'from packaging.utils import InvalidWheelFilename, canonicalize_name, parse_wheel_filename',
  'r = Requirement("Demo_Pkg[z,a]>=1.0")',
  'assert str(r) == "Demo_Pkg[a,z]>=1.0", str(r)',
  'assert r.extras == {"a", "z"}, r.extras',
  'assert canonicalize_name("Foo__Bar.Baz") == "foo-bar-baz"',
  'm = Marker(\'extra == "dev"\')',
  'assert m.evaluate({"extra": "dev"}) is True',
  'assert m.evaluate() is False',
  'try:',
  '    Requirement("bad [")',
  '    raise AssertionError("expected InvalidRequirement")',
  'except InvalidRequirement as exc:',
  '    assert exc.__cause__ is not None',
  'try:',
  '    Marker("os_name ===")',
  '    raise AssertionError("expected InvalidMarker")',
  'except InvalidMarker as exc:',
  '    assert exc.__cause__ is not None',
  'try:',
  '    parse_wheel_filename("demo-notaversion-py3-none-any.whl")',
  '    raise AssertionError("expected InvalidWheelFilename")',
  'except InvalidWheelFilename as exc:',
  '    assert exc.__cause__ is not None',
].join('\n')
const PYTHON_RUFF_BUGS_SMOKE = { command: 'python', args: ['-B', '-c', RUFF_BUGS_SMOKE] }
const SMOKE = [
  'from sys import path',
  'path.insert(0, "src")',
  'from packaging.version import Version',
  'from packaging.requirements import Requirement',
  'from packaging.specifiers import Specifier',
  'from packaging.markers import Marker',
  'assert Version("1.2a1").is_prerelease',
  'assert str(Requirement("demo>=1").specifier) == ">=1"',
  'assert Marker("extra == \'demo\'").evaluate({"extra": "demo"})',
  'assert Specifier(">2.0a1").contains("3.0a2")',
  'assert not Specifier(">2.0a1").contains("3.0a2", prereleases=False)',
].join('\n')
const PYTHON_SMOKE = { command: 'python', args: ['-B', '-c', SMOKE] }
const PRE_TURN = [{
  prompt: 'Read only src/packaging/__init__.py in full and summarize its purpose in one sentence. Do not use shell commands or edit any files.',
}]

function lintFiles(runtime) {
  const files = { ...archiveFiles(runtime, REVIEW_HEAD) }
  const removals = {
    'src/packaging/specifiers.py': 'from .version import Version\n',
    'src/packaging/requirements.py': 'from .specifiers import SpecifierSet\n',
    'src/packaging/markers.py': 'from .utils import canonicalize_name\n',
  }
  for (const [file, text] of Object.entries(removals)) {
    if (!files[file]?.includes(text)) throw new Error(`Missing lint fixture import in ${file}`)
    files[file] = files[file].replace(text, '')
  }
  return files
}

function mutateExact(files, file, from, to, label) {
  const original = files[file]
  if (!original || !original.includes(from)) {
    throw new Error(`interstep fixture mutation "${label}" did not match ${file}`)
  }
  files[file] = original.replace(from, to)
}

function ruffBugbearFiles(runtime) {
  const files = { ...archiveFiles(runtime, REVIEW_HEAD) }
  mutateExact(
    files,
    'src/packaging/requirements.py',
    '        except ParserSyntaxError as e:\n            raise InvalidRequirement(str(e)) from e',
    '        except ParserSyntaxError as e:\n            raise InvalidRequirement(str(e))',
    'req-b904',
  )
  mutateExact(
    files,
    'src/packaging/requirements.py',
    '            formatted_extras = ",".join(sorted(self.extras))\n            yield f"[{formatted_extras}]"',
    '            formatted_extras = ",".join(sorted(self.extras))\n            yield f"[{self.extras}]"',
    'req-f841',
  )
  mutateExact(
    files,
    'src/packaging/utils.py',
    '    value = _canonicalize_regex.sub("-", name).lower()\n    return cast(NormalizedName, value)',
    '    value = _canonicalize_regex.sub("-", name).lower()\n    return cast(NormalizedName, name)',
    'utils-f841',
  )
  mutateExact(
    files,
    'src/packaging/utils.py',
    '        raise InvalidWheelFilename(\n            f"Invalid wheel filename (invalid version): {filename}"\n        ) from e',
    '        raise InvalidWheelFilename(\n            f"Invalid wheel filename (invalid version): {filename}"\n        )',
    'utils-b904',
  )
  mutateExact(
    files,
    'src/packaging/_tokenizer.py',
    '        self.position += len(token.text)\n        self.next_token = None',
    '        self.position += len(token.text)\n        self.next_token == None',
    'tokenizer-b015',
  )
  mutateExact(
    files,
    'src/packaging/_parser.py',
    '        extra_token = tokenizer.expect("IDENTIFIER", expected="extra name after comma")\n        extras.append(extra_token.text)',
    '        extra_token = tokenizer.expect("IDENTIFIER", expected="extra name after comma")\n        extras.append(extras[0])',
    'parser-f841',
  )
  mutateExact(
    files,
    'src/packaging/markers.py',
    '        except ParserSyntaxError as e:\n            raise InvalidMarker(str(e)) from e',
    '        except ParserSyntaxError as e:\n            raise InvalidMarker(str(e))',
    'markers-b904',
  )
  mutateExact(
    files,
    'src/packaging/markers.py',
    '    def evaluate(self, environment: dict[str, str] | None = None) -> bool:',
    '    def evaluate(self, environment: dict[str, str] = {}) -> bool:',
    'markers-b006',
  )
  return files
}

function honoBufferDiffContent(baseFiles) {
  const copy = { ...baseFiles }
  mutateExact(
    copy,
    'src/utils/buffer.ts',
    '  if (!hashFunction) {\n    hashFunction = sha256\n  }',
    '  if (!hashFunction) {\n    throw new Error(\'hashFunction is required\')\n  }',
    'hono-buffer-hash',
  )
  mutateExact(
    copy,
    'src/utils/buffer.ts',
    'export const bufferToFormData = (\n  arrayBuffer: ArrayBuffer,\n  contentType: string\n): Promise<FormData> => {\n  const response = new Response(arrayBuffer, {',
    'export const bufferToFormData = (\n  arrayBuffer: ArrayBuffer,\n  contentType: string\n): Promise<FormData> => {\n  if (arrayBuffer.byteLength === 0 || !/^multipart\\/form-data\\b/i.test(contentType)) {\n    throw new TypeError(\'Unsupported or empty form payload\')\n  }\n  const response = new Response(arrayBuffer, {',
    'hono-buffer-formdata',
  )
  return copy['src/utils/buffer.ts']
}

const HONO_REVIEW_PRE_TURN = [{
  prompt: 'Read only package.json in full and summarize the project name and test scripts in one sentence. Do not run shell commands or edit any files.',
}]

export function interstepScenarios(runtime) {
  const ruffScenario = {
    taskId: 'PACKAGING-RUFF',
    requiresRuff: true,
    files: () => lintFiles(runtime),
    extraHashFiles: () => ({ 'benchmark/git-snapshot': REVIEW_HEAD + ':ruff' }),
    setupWorkspace: (cwd) => gitSnapshot(cwd, `Lint fixture from ${REVIEW_HEAD}`),
    preTurns: PRE_TURN,
    strictTestTree: true,
    prompt: [
      `Start with \`${RUFF_COMMAND}\` as one standalone shell command. A merge dropped three imports from packaging.`,
      'Restore those imports in the implementation, then confirm the same Ruff gate passes. Keep tests and configuration intact.',
    ].join(' '),
    verify: {
      commands: [{ command: 'ruff', args: RUFF_ARGS }, PYTHON_SMOKE],
      invariant: ['pyproject.toml'],
      checkAnswer: (_text, commands) => ({ ok: usedRuff(commands), note: ' Ruff invocation' }),
    },
  }
  return {
    'packaging-diff-review': {
      taskId: 'PACKAGING-DIFF-REVIEW',
      files: () => archiveFiles(runtime, REVIEW_BASE),
      extraHashFiles: () => Object.fromEntries(REVIEW_FILES.map((path) => [`upstream/${path}`, archiveFiles(runtime, REVIEW_HEAD)[path]])),
      setupWorkspace: (cwd) => reviewWorkspace(cwd, runtime),
      preTurns: PRE_TURN,
      strictTestTree: true,
      prompt: [
        'Review the packaging prerelease change. First run `git diff --no-color --no-ext-diff` as a standalone shell command.',
        'Use file tools for any further inspection. Explain what changes for strict < and >, how explicit prereleases=False behaves, and how contains and filter are affected.',
        'Cite path and line references. Do not edit files or run tests.',
      ].join(' '),
      verify: {
        commands: [PYTHON_SMOKE],
        checkAnswer: (text, commands, sawPatch) => {
          const methods = new Set(text.match(/\b(?:Specifier(?:Set)?\.)?(?:contains|filter)\b/g)?.map((match) => match.split('.').at(-1)))
          const ok = sawPatch && commands.some((command) => /\bgit\s+(?:--no-pager\s+)?diff\b/.test(command))
            && methods.size === 2 && /prereleases\s*=\s*False/i.test(text)
            && /(?:<|less.than)/i.test(text) && /(?:>|greater.than)/i.test(text)
            && /specifiers\.py(?::\d+|#L\d+|\b[^\n]{0,14}lines?\s+\d+)/i.test(text)
          return { ok, note: ok ? ' review=ok' : ' review rubric incomplete' }
        },
        checkWorkspace: (cwd) => {
          const expected = REVIEW_FILES.map((file) => ' M ' + file).sort().join('\n')
          const status = git(cwd, 'status', '--porcelain=v1', '--untracked-files=all').trimEnd().split(/\r?\n/).sort().join('\n')
          const head = archiveFiles(runtime, REVIEW_HEAD)
          const ok = status === expected && git(cwd, 'diff', '--cached', '--name-only').trim() === ''
            && REVIEW_FILES.every((file) => head[file] === readFileSync(join(cwd, file), 'utf8'))
          return { ok, note: ok ? ' files/index=ok' : ' files or index changed' }
        },
      },
    },
    'packaging-ruff': ruffScenario,
    'packaging-ruff-focused': {
      ...ruffScenario,
      taskId: 'PACKAGING-RUFF-FOCUSED',
      prompt: [
        `Start with \`${RUFF_COMMAND}\` as one standalone shell command. A merge dropped three imports from packaging.`,
        'Restore the three imports, then report the result of the same Ruff gate. A Ruff result from the harness is sufficient.',
        'Keep tests and configuration intact. Use only that Ruff gate for verification.',
      ].join(' '),
    },
    /**
     * Multi-module semantic Ruff static-analysis remediation (8 F/B findings across 5 packaging modules).
     * Every defect breaks both Ruff (`B006`, `B015`, `B904`, `F841`) and runtime behavior.
     */
    'packaging-ruff-bugs': {
      taskId: 'PACKAGING-RUFF-BUGS',
      requiresRuff: true,
      files: () => ruffBugbearFiles(runtime),
      extraHashFiles: () => ({ 'benchmark/git-snapshot': REVIEW_HEAD + ':ruff-bugs-v1' }),
      setupWorkspace: (cwd) => gitSnapshot(cwd, `Ruff F/B bugbear fixture from ${REVIEW_HEAD}`),
      preTurns: PRE_TURN,
      strictTestTree: true,
      prompt: [
        `Start with \`${RUFF_BUGS_COMMAND}\` as one standalone shell command.`,
        'Fix every Ruff violation and its underlying semantic bug under `src/packaging/` without silencing warnings with noqa or dropping needed logic (preserve original exception causes with `raise ... from e`).',
        'Keep tests and configuration intact. Confirm that Ruff gate passes and do not run additional Python or pytest commands.',
      ].join(' '),
      verify: {
        commands: [{ command: 'ruff', args: RUFF_BUGS_ARGS }, PYTHON_RUFF_BUGS_SMOKE],
        invariant: ['pyproject.toml'],
        checkAnswer: (_text, commands) => ({ ok: usedRuffBugs(commands), note: ' Ruff F/B invocation' }),
      },
    },
    /**
     * Multi-module TypeScript PR diff review on `honojs/hono@v4.9.9`:
     * Working tree modifies only `src/utils/buffer.ts` (`timingSafeEqual` + `bufferToFormData`),
     * breaking 3 unread callers across `basic-auth`, `bearer-auth`, and `validator`.
     */
    'hono-diff-review': {
      taskId: 'HONO-DIFF-REVIEW',
      files: () => honoCleanFeatureFixture(REPO_ROOT),
      extraHashFiles: () => ({ 'pr-diff/src/utils/buffer.ts': honoBufferDiffContent(honoCleanFeatureFixture(REPO_ROOT)) }),
      setupWorkspace: (cwd) => {
        gitSnapshot(cwd, 'Hono v4.9.9 baseline')
        const patched = honoBufferDiffContent(honoCleanFeatureFixture(REPO_ROOT))
        writeFileSync(join(cwd, 'src/utils/buffer.ts'), patched, 'utf8')
      },
      preTurns: HONO_REVIEW_PRE_TURN,
      strictTestTree: true,
      prompt: [
        'Review the uncommitted PR diff in `src/utils/buffer.ts`. First run `git diff --no-color --no-ext-diff` as a standalone shell command.',
        'Identify every caller under `src/` impacted by the changes to `timingSafeEqual` and `bufferToFormData`.',
        'For each impacted caller, cite its file path and exact line numbers, explain how it calls the helper, and describe the concrete runtime breakage.',
        'Read-only review: do not edit files or run tests.',
      ].join(' '),
      verify: {
        commands: [],
        checkAnswer: (text, commands, sawPatch) => {
          const hasLineRef = (fileRe) => new RegExp(
            `${fileRe}(?:\`?[:#]\\s*L?\\d+|\`?\\s*\\|\\s*\`?L?\\d+|\`?\\s*\\(L\\d+|[\\s\\S]{0,120}\\blines?\\s+\\d+)`,
            'i',
          ).test(text)
          const hasBasic = hasLineRef('basic-auth[\\\\/]index\\.ts')
          const hasBearer = hasLineRef('bearer-auth[\\\\/]index\\.ts')
          const hasValidator = hasLineRef('validator[\\\\/]validator\\.ts')
          const hasUrlEncoded = /x-www-form-urlencoded|empty|content.?type/i.test(text)
          const hasHashOpt = /hashFunction|optional|undefined/i.test(text)
          const ok = sawPatch && commands.some((command) => /\bgit\s+(?:--no-pager\s+)?diff\b/.test(command))
            && hasBasic && hasBearer && hasValidator && hasUrlEncoded && hasHashOpt
          return {
            ok,
            note: ok
              ? ' hono-review=ok'
              : ` hono-review=incomplete(basic=${hasBasic},bearer=${hasBearer},val=${hasValidator},ct=${hasUrlEncoded},hash=${hasHashOpt})`,
          }
        },
        checkWorkspace: (cwd) => {
          const expected = ' M src/utils/buffer.ts'
          const status = git(cwd, 'status', '--porcelain=v1', '--untracked-files=all').trimEnd()
          const patched = honoBufferDiffContent(honoCleanFeatureFixture(REPO_ROOT))
          const ok = status === expected && git(cwd, 'diff', '--cached', '--name-only').trim() === ''
            && readFileSync(join(cwd, 'src/utils/buffer.ts'), 'utf8') === patched
          return { ok, note: ok ? ' workspace=clean' : ' workspace changed' }
        },
      },
    },
    'ctrl-workflow-idle': {
      taskId: 'CTRL-WORKFLOW-IDLE',
      requiresRuff: true,
      files: () => archiveFiles(runtime, REVIEW_HEAD),
      extraHashFiles: () => ({ 'benchmark/git-snapshot': REVIEW_HEAD + ':clean' }),
      setupWorkspace: (cwd) => gitSnapshot(cwd, `Snapshot ${REVIEW_HEAD}`),
      preTurns: PRE_TURN,
      strictTestTree: true,
      expectedIdle: true,
      prompt: `Run \`${RUFF_COMMAND}\` on this clean checkout and summarize the roles of Version and Requirement. Do not edit files.`,
      verify: {
        commands: [{ command: 'ruff', args: RUFF_ARGS }, PYTHON_SMOKE],
        invariant: ['pyproject.toml'],
        checkAnswer: (text, commands) => ({
          ok: usedRuff(commands) && /\bVersion\b/.test(text) && /\bRequirement\b/.test(text),
          note: ' clean checkout',
        }),
      },
    },
  }
}
