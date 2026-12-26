<p align="center"><img src="docs/assets/readme-banner.svg" alt="CI Diet" width="820"></p>

# CI Diet

[English](README.md) · [한국어](README.ko.md) · [简体中文](README.zh-Hans.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md)

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-ci-diet"><img src="https://img.shields.io/npm/v/dsh-ci-diet.svg" alt="npm 버전"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="라이선스: MIT"></a>
  <a href="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml"><img src="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

GitHub Actions 워크플로와 실행 이력을 분석해 불필요한 러너 사용을 찾고, 검토 가능한 YAML 패치를 준비합니다.

CI Diet는 알파 단계의 CLI이자 DeepSeek Harness(DSH) 플러그인입니다. 워크플로 정의를 오프라인으로 스캔하고, 네트워크 접근이 켜져 있을 때 `gh` CLI로 GitHub Actions 이력을 읽습니다. 발견 사항과 좁은 범위의 YAML 수정안을 제시하되 워크플로를 자동으로 바꾸지는 않습니다.

## 주요 기능

- **정적 및 이력 분석**: `.github/workflows`를 오프라인으로 스캔하고, 필요 시 읽기 전용 `gh` API 요청으로 실행과 job 이력을 동기화합니다.
- **승인 기반 YAML 패치**: 바이트 범위 수정안(`CD001`, `CD005`, `CD006`, `CD008`)을 미리 보고, 다이제스트와 백업을 검증한 뒤 사람 승인 후에만 기록합니다.
- **전후 측정**: 선택한 실행을 비교(`measure`, `compare`)하고, 관찰된 러너 초와 모델링 추정치를 분리해 보여줍니다.
- **PR 및 포트폴리오 워크플로**: Git 커밋 차이에서 새 후보를 검사하고(`pr-check`), 여러 저장소를 비교하며(`portfolio`), 주기적 요약을 만들고(`digest`), GitHub 사용량 CSV를 오프라인으로 대조합니다(`billing reconcile`).
- **DSH 연동**: `ci_diet_*` 모델 도구와 **Settings → CI Diet**, **CI Diet 검토** 화면을 등록합니다.

## 설치

Node `^22.19.0 || >=24.0.0`이 필요합니다. DSH 플러그인은 DSH `>=0.2.1-rc.2`가 필요합니다.

```bash
npm install --global dsh-ci-diet@latest
ci-diet --version
dsh plugin --profile web add dsh-ci-diet@latest
dsh --profile web
```

플러그인은 DSH 도구(`ci_diet_scan`, `ci_diet_sync`, `ci_diet_report`, `ci_diet_prune`, `ci_diet_plan`)와 **Settings → CI Diet**, **CI Diet 검토** 화면을 등록합니다. 패키지를 설치하는 것만으로 저장소를 스캔하거나 워크플로를 수정하지 않습니다. 전역 CLI를 설치하지 않았다면 `ci-diet` 대신 `npx dsh-ci-diet@latest`를 사용하세요.

## 빠른 시작

대상 저장소에서 실행합니다. `scan`은 오프라인으로 동작해 보고서를 저장합니다. `sync --network`는 인증된 `gh` CLI로 읽기 전용 GitHub API 요청을 보내 최근 실행과 job을 가져옵니다.

```bash
ci-diet scan --cwd .
gh auth status
ci-diet sync --cwd . --network
ci-diet report --cwd .
ci-diet report --cwd . --format html --out report.html
```

`gh`에는 Actions 실행과 job 읽기 권한이 필요하며 쓰기 권한은 필요 없습니다. HTML 보고서는 인라인 CSS만 포함한 단일 파일로, 스크립트와 외부 요청이 없습니다. DSH에서는 `ci_diet_scan`과 `ci_diet_sync`가 모두 설정된 상태 디렉터리에 보고서를 저장합니다.

![스캔, 미리보기, 사람의 승인, 적용, 측정으로 이어지는 CI Diet 흐름](docs/assets/workflow.svg)

## 패치 워크플로

변경은 **스캔 → 미리보기 → 승인 → 적용 → 측정** 순서로 진행됩니다. `ci_diet_plan`을 포함한 DSH 모델 도구는 수정안 미리보기와 plan digest 계산만 할 수 있으며 승인, 적용, 되돌리기는 할 수 없습니다. 승인, 적용, 되돌리기는 CLI 또는 **CI Diet 검토** 화면에서 plan digest 끝자리나 change ID를 입력해 실행합니다.

```bash
ci-diet plan --cwd . --rule CD006 --workflow .github/workflows/ci.yml --job test --step 1
ci-diet plans --cwd . --plan PLAN_ID
ci-diet approve --cwd . --plan PLAN_ID --confirm CONFIRMATION
ci-diet apply --cwd . --plan PLAN_ID
ci-diet measure --cwd . --change CHANGE_ID --before-runs 100,101 --after-runs 110,111 --network
ci-diet revert --cwd . --change CHANGE_ID
```

각 승인은 해당 plan digest 하나에만 유효합니다. `apply`는 백업을 만든 뒤 기존 워크플로 파일 하나의 계획된 바이트 범위만 수정하며, 원본 해시, 의존성 해시, 정책, 다이제스트, 잠금, 백업 무결성을 검증합니다. `revert`는 백업을 복원합니다. CI Diet는 commit, push, deploy, 워크플로 실행, branch protection 변경, artifact 삭제를 하지 않습니다.

## 규칙

<p align="center">
  <img src="docs/assets/settings-preview.png" alt="DSH의 CI Diet 설정 화면" width="820">
</p>
<p align="center"><sub>DSH의 Settings → CI Diet 화면입니다.</sub></p>

| 규칙 | 기본값 | 대상 | 결과 |
| --- | --- | --- | --- |
| `CD001` | 켜짐 | 새 커밋에 의해 대체된 PR 실행 | `concurrency` 패치 계획 |
| `CD002` | 켜짐 | 겹치거나 중복된 트리거 | 설명 |
| `CD003` | 꺼짐 | 문서 전용 변경에 실행되는 무거운 검사 | 설명 |
| `CD004` | 켜짐 | 정적으로 풀 수 있는 큰 matrix | 검토 메모 |
| `CD005` | 꺼짐 | timeout이 없는 job | `timeout-minutes` 패치 계획 |
| `CD006` | 켜짐 | 명시적 캐시 없는 지원 대상 npm, pnpm, Bun frozen install | 다운로드 캐시 패치 계획 |
| `CD008` | 켜짐 | 필요 이상 긴 artifact 보존 | 사람 확인 기반 `retention-days` 패치 계획 |

- `CD003`과 `CD005`는 기본으로 꺼져 있습니다.
- `CD002`, `CD003`, `CD004`는 보고 전용이며 패치를 만들지 않습니다.
- `CD005`는 정상 실행을 단축하는 것이 아니라 비정상 실행을 제한합니다.
- `CD008`은 러너 시간이 아니라 artifact 저장 보존 기간을 바꿉니다.
- 보조 조언 규칙인 `CD009`(캐시 검토)와 `CD010`(재시도)은 `ci-diet review cache`, `ci-diet report --focus retries`로 확인할 수 있습니다.

## 패치 예시 (CD006)

추적 중인 manifest와 lockfile이 있는 `actions/setup-node@v3`–`@v7` + `npm ci` 구성(`packageManager` 또는 `devEngines.packageManager`에 npm이 선언되지 않은 경우)에서 `CD006`은 캐시 입력만 추가합니다.

**변경 전**

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci
```

**변경 후**

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm
          cache-dependency-path: package-lock.json
      - run: npm ci
```

`--step 1`은 0부터 시작하는 YAML 배열 인덱스입니다(`checkout`이 `0`, `setup-node`가 `1`). pnpm, Bun, 가드 조건은 [플러그인 안내](docs/guide/plugin.md)와 [규칙 사양](docs/spec/rules.md#cd006-npmpnpmbun-download-cache)을 참고하세요.

## 자주 쓰는 명령

분석할 저장소에서 실행합니다. `--network`를 넘기지 않으면 로컬 상태만 사용합니다. 전체 옵션은 [플러그인 안내](docs/guide/plugin.md#local-optimization-review)를 참고하세요.

```bash
ci-diet analyze
ci-diet review list --goal quick-wins
ci-diet review cache
ci-diet review dashboard
ci-diet next --limit 5
ci-diet review rules
ci-diet impact --period monthly
```

| 작업 | 명령 |
| --- | --- |
| 실행 환경 확인 | `ci-diet doctor` (오프라인) 또는 `ci-diet doctor --network` (`gh` 인증 확인) |
| PR의 새 발견 사항 검사 | `ci-diet pr-check --base origin/main --head HEAD` ([안내](docs/guide/plugin.md#checking-prs-for-new-workflow-candidates)) |
| 수집 범위와 요청 한도 사전 확인 | `ci-diet portfolio --preview --profile portfolio.json` |
| 여러 저장소 비교 | `ci-diet portfolio --profile portfolio.json --network` ([안내](docs/guide/plugin.md#comparing-multiple-repositories)) |
| 주간 요약 생성 | `ci-diet digest --checkout . --period weekly --network` ([안내](docs/guide/plugin.md#scheduled-optimization-digests)) |
| 발견 사항·규칙 품질 검토 | `ci-diet review list`로 판정 기록, 임시 숨김, 패치 이력 및 규칙 품질 확인 ([안내](docs/guide/plugin.md#reviewing-findings-and-rule-quality)) |
| GitHub 사용량 CSV 대조 | `ci-diet billing reconcile --help` ([안내](docs/guide/plugin.md#reconcile-github-usage-offline)) |
| 적용한 변경 효과 측정 | `ci-diet measure --change CHANGE_ID --suggest` 또는 `--saved` ([안내](docs/guide/plugin.md#measuring-an-applied-change)) |
| 집계 JSON 내보내기 | `ci-diet report --contract summary-v1` ([안내](docs/guide/plugin.md#json-export-contract-v1)) |

## 측정과 한계

- 실제 실행으로 측정하기 전까지 모든 발견 사항과 계획은 추정치입니다. 이력이나 워크플로 귀속이 불완전하면 결과가 부정확할 수 있습니다.
- 의존성 캐시는 restore와 save 단계를 추가하므로 설치 시간보다 오버헤드가 클 수 있습니다. 캐시 단계를 포함한 비슷한 조건의 cold/warm 실행을 비교하세요.
- `measure`는 선택한 표본에 한해 관찰된 러너 시간 차이, 성공률, 재실행률을 보고합니다. 인과관계를 단정하거나 실제 청구서를 재현하지 않습니다.
- 원본 해시 불일치, 승인 만료, 정책 검사는 해결될 때까지 쓰기를 차단합니다.

| 지표 | 의미 |
| --- | --- |
| `observedRunnerSeconds` | 수집한 실행에서 관찰한 러너 시간 |
| `modeledRoundedMinutes` | job별 분을 올림한 추정치 |
| `listPriceUsd` | 설정 또는 내장 가격 스냅샷 기준 정가 추정치 |
| `actualBilledUsd` | 청구 데이터로 확인되기 전까지 `unknown` |

## 기본 DSH 설정

- **스위치**: `preflightEnabled`, `networkEnabled`, `localApplyEnabled`는 켜져 있고 `preflightBlocking`, `billingUsage`는 꺼져 있습니다.
- **규칙**: `CD001`, `CD002`, `CD004`, `CD006`, `CD008`은 켜져 있고 `CD003`, `CD005`는 직접 켜기 전까지 꺼져 있습니다.
- **Preflight**: stateless DSH bash 도구에서 지원하는 배포 명령을 로컬로 점검하고, 해석할 수 없는 셸은 건너뜁니다.
- **네트워크**: CLI는 GitHub API 호출에 `--network`가 필요합니다. DSH에서는 `networkEnabled`가 검토 화면의 이력 동기화와 실시간 측정을 제어합니다.
- **업데이트**: `@latest`로 설치 명령을 다시 실행한 뒤 DSH를 재시작하세요.

## 소스에서 빌드

저장소 루트에서 Bun으로 CLI와 플러그인 타르볼을 빌드합니다. `<version>`은 `package.json`의 버전으로 바꾸세요.

```bash
bun install --frozen-lockfile
bun run build
node dist/cli/index.js --version
npm pack --ignore-scripts
dsh plugin --profile web add ./dsh-ci-diet-<version>.tgz
```

위 CLI 명령을 소스 빌드로 실행하려면 대상 저장소 디렉터리에서 `ci-diet` 대신 `node /path/to/dsh-ci-diet/dist/cli/index.js`를 사용하세요.

## 문서

| 주제 | 문서 |
| --- | --- |
| 설치, 설정, CLI, 검토, 측정 | [플러그인 안내](docs/guide/plugin.md) · [측정](docs/guide/plugin.md#measuring-an-applied-change) |
| 제품 범위와 계약 지도 | [사양 색인](docs/spec/README.md) |
| 규칙, 비용 모델, 패치, 저장소 | [규칙](docs/spec/rules.md) · [비용 모델](docs/spec/cost-model.md) · [패치 모델](docs/spec/patch-model.md) · [저장소](docs/spec/storage.md) |
| 캐시 오버헤드 측정 사례 | [2026-10-25 캐시 검토](docs/measurements/2026-10-25-cache-review.md) |
| 릴리스 이력 | [변경 로그](CHANGELOG.md) |

## 기여와 라이선스

버그 제보나 범위가 분명한 제안은 [GitHub Issues](https://github.com/0disoft/dsh-ci-diet/issues)에 올려 주세요. 규칙이나 계약 변경을 제안하기 전에 [플러그인 안내](docs/guide/plugin.md)와 [아키텍처 결정](docs/spec/decisions.md)을 먼저 확인하세요. 상세 사양과 공개 문서는 영어로 유지합니다.

MIT © Rodisoft
