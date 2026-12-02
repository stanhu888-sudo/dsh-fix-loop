import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

export const PACKAGING_SNAPSHOT = 'cf2cbe2aec28f87c6228a6fb136c27931c9af407'
const REQUIRED_FILES = ['src/packaging/specifiers.py', 'tests/test_specifiers.py']
const CACHE = new Map()

export function snapshotArchivePath(runtime, sha = PACKAGING_SNAPSHOT) {
  return join(runtime, `packaging-${sha.slice(0, 7)}.tar.gz`)
}

function archiveFiles(runtime, sha) {
  const archive = snapshotArchivePath(runtime, sha)
  if (CACHE.has(archive)) return CACHE.get(archive)
  const prefix = `packaging-${sha}/`
  const paths = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8', windowsHide: true })
    .trim().split(/\r?\n/).filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length))
    .filter((name) => /^(?:src\/packaging\/[\w./-]+\.py|tests\/[\w./-]+\.py|pyproject\.toml)$/.test(name) && !name.includes('..'))
  const files = Object.fromEntries(paths.map((name) => [name, execFileSync('tar', ['-xOf', archive, prefix + name], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 2 * 1024 * 1024,
  })]))
  for (const path of REQUIRED_FILES) {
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

function mutateExact(files, file, from, to, label) {
  const original = files[file]
  if (!original || !original.includes(from)) {
    throw new Error(`interstep fixture mutation "${label}" did not match ${file}`)
  }
  files[file] = original.replace(from, to)
}

function ruffBugbearFiles(runtime) {
  const files = { ...archiveFiles(runtime, PACKAGING_SNAPSHOT) }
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

export function interstepScenarios(runtime) {
  return {
    /**
     * Multi-module semantic Ruff static-analysis remediation (8 F/B findings across 5 packaging modules).
     * Every defect breaks both Ruff (`B006`, `B015`, `B904`, `F841`) and runtime behavior.
     */
    'packaging-ruff-bugs': {
      taskId: 'PACKAGING-RUFF-BUGS',
      requiresRuff: true,
      files: () => ruffBugbearFiles(runtime),
      extraHashFiles: () => ({ 'benchmark/git-snapshot': PACKAGING_SNAPSHOT + ':ruff-bugs-v1' }),
      setupWorkspace: (cwd) => gitSnapshot(cwd, `Ruff F/B bugbear fixture from ${PACKAGING_SNAPSHOT}`),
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
    'ctrl-workflow-idle': {
      taskId: 'CTRL-WORKFLOW-IDLE',
      requiresRuff: true,
      files: () => archiveFiles(runtime, PACKAGING_SNAPSHOT),
      extraHashFiles: () => ({ 'benchmark/git-snapshot': PACKAGING_SNAPSHOT + ':clean' }),
      setupWorkspace: (cwd) => gitSnapshot(cwd, `Snapshot ${PACKAGING_SNAPSHOT}`),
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
