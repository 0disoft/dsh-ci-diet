<p align="center"><img src="docs/assets/readme-banner.svg" alt="CI Diet" width="820"></p>

# CI Diet

[English](README.md) · [한국어](README.ko.md) · [简体中文](README.zh-Hans.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md)

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-ci-diet"><img src="https://img.shields.io/npm/v/dsh-ci-diet.svg" alt="npm 버전"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="라이선스: MIT"></a>
  <a href="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml"><img src="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

**불필요하게 반복되거나 오래 걸리는 GitHub Actions 작업을 찾고, 적용 전에 YAML 수정안을 검토하세요.**

CI Diet는 알파 단계의 CLI이자 DeepSeek Harness(DSH) 플러그인입니다. workflow 정의와, 켜져 있을 때 GitHub Actions 이력을 읽고 발견 사항을 보여줍니다. workflow는 스스로 바꾸지 않고 좁은 범위의 YAML 수정안을 준비합니다.

## 설치

CLI는 Node `^22.19.0 || >=24.0.0`이 필요합니다.

```bash
npm install --global dsh-ci-diet@latest
ci-diet --version
dsh plugin --profile web add dsh-ci-diet@latest
dsh --profile web
```

플러그인은 DSH 도구와 **Settings → CI Diet**, **CI Diet 검토** 화면을 등록합니다. 설치만으로 저장소를 스캔하거나 러너 시간을 줄이거나 workflow를 수정하지 않습니다. 전역 CLI를 설치하지 않았다면 `ci-diet` 대신 `npx dsh-ci-diet@latest`를 쓰면 됩니다.

## v0.45.0 소스에서 실행

`v0.45.0` 소스는 프로젝트 루트에서 Bun으로 빌드할 수 있습니다. 변경 내역은 [변경 로그](CHANGELOG.md)를 참고하세요.

```bash
bun install --frozen-lockfile
bun run build
node dist/cli/index.js --version
npm pack --ignore-scripts
dsh plugin --profile web add ./dsh-ci-diet-0.45.0.tgz
```

소스에서 빌드한 CLI로 아래 예시를 실행하려면 `ci-diet`를 `node /path/to/dsh-ci-diet/dist/cli/index.js`로 바꿔 실행하세요. 작업 디렉터리는 분석할 저장소로 설정합니다.

분석할 저장소에서 로컬 v0.44 빌드로 실행하세요. [CLI](docs/guide/plugin.md#local-optimization-review-in-v044)

```bash
ci-diet analyze
ci-diet review list --goal quick-wins
ci-diet review cache
ci-diet review dashboard
ci-diet next --limit 5
ci-diet review rules
ci-diet impact --period monthly
```

| 작업 | 명령과 안내 |
| --- | --- |
| 설치 환경 확인 | `ci-diet doctor`로 오프라인 진단을 실행합니다. GitHub 인증은 `ci-diet doctor --network`로 확인하고, 추천 순서는 `ci-diet review list`로 확인합니다. |
| PR의 새 워크플로 발견 사항 검사 | `ci-diet pr-check --base origin/main --head HEAD`로 로컬 Git 커밋을 비교합니다. [PR 검사](docs/guide/plugin.md#checking-prs-for-new-workflow-candidates) |
| 여러 저장소 비교 | `ci-diet portfolio --profile portfolio.json --network`로 중단 후 이어서 실행할 수 있는 수집을 시작합니다. [포트폴리오 프로필](docs/guide/plugin.md#comparing-multiple-repositories) |
| 주간 최적화 리포트 | [`ci-diet digest --checkout . --period weekly --network`](docs/guide/plugin.md#scheduled-optimization-digests) |
| 발견 사항 검토 | `ci-diet review list`로 저장된 발견 사항을 엽니다. CLI와 DSH에서 판정을 기록하고 임시로 숨기거나 패치 이력과 CD003·CD005 품질을 검토할 수 있습니다. [발견 사항 검토](docs/guide/plugin.md#reviewing-findings-and-rule-quality) |
| GitHub 사용량 대조 | `ci-diet billing reconcile --help`에서 다운로드한 사용량 CSV를 저장된 증거와 오프라인으로 대조하는 데 필요한 입력을 확인합니다. [사용량 대조](docs/guide/plugin.md#reconcile-github-usage-offline) |
| 변경 효과 측정 | `ci-diet measure --change CHANGE_ID --suggest`로 저장된 이력에서 후보 실행을 찾습니다. `--saved`로 저장한 측정값을 오프라인에서 다시 엽니다. [변경 효과 측정](docs/guide/plugin.md#measuring-an-applied-change) |
| 집계 JSON 공유 | `ci-diet report --contract summary-v1`로 커버리지와 집계 지표를 내보냅니다. [JSON 출력 계약](docs/guide/plugin.md#json-export-contract-v1) |

## 첫 스캔과 이력

확인할 저장소에서 아래 명령을 실행합니다. 정적 스캔은 오프라인으로 실행되고 보고서를 저장합니다. 이력 동기화는 인증된 `gh` CLI에서 읽기 전용 GitHub API 요청으로 최근 실행과 job을 읽는 별도 네트워크 단계입니다.

```bash
ci-diet scan --cwd .
gh auth status
ci-diet sync --cwd . --network
ci-diet report --cwd .
ci-diet report --cwd . --format html --out report.html
```

`gh`에는 저장소의 Actions 실행과 job 읽기 권한이 필요합니다. CI Diet는 GitHub 쓰기 권한을 요구하지 않습니다. HTML 보고서는 인라인 CSS를 쓴 자체 완결형 파일 하나이며 스크립트와 외부 요청이 없습니다. DSH에서는 `ci_diet_scan`과 `ci_diet_sync`가 모두 보고서를 저장하며, 새 플러그인 프로필은 네트워크 접근과 preflight가 기본으로 켜져 있습니다.

![스캔, 미리보기, 사람의 승인, 적용, 측정으로 이어지는 CI Diet 흐름](docs/assets/workflow.svg)

## 찾는 것

<p align="center">
  <img src="docs/assets/settings-preview.png" alt="배포 전 점검과 이력 분석이 켜진 CI Diet 영문 설정 화면" width="820">
</p>
<p align="center"><sub>Settings → CI Diet 영문 화면입니다. 배포 전 점검과 이력 분석은 기본으로 켜져 있습니다.</sub></p>

| 규칙 | 기본값 | 찾는 것 | 보통의 결과 |
| --- | --- | --- | --- |
| CD001 | 켜짐 | 더 새 커밋 때문에 불필요해진 PR 실행 | `concurrency` 계획 |
| CD002 | 켜짐 | 겹치거나 중복된 트리거 후보 | 설명 |
| CD003 | 꺼짐 | 선언된 문서 전용 변경에 실행되는 무거운 검사 | 설명 |
| CD004 | 켜짐 | 정적으로 풀 수 있는 큰 matrix | 검토 메모 |
| CD005 | 꺼짐 | timeout이 없는 job | 측정된 `timeout-minutes` 계획 |
| CD006 | 켜짐 | 명시적 캐시 없이 실행되는 지원 대상 npm, pnpm, Bun frozen install | 다운로드 캐시 계획 |
| CD008 | 켜짐 | 필요한 기간보다 긴 artifact 보존 | 사람 확인을 거치는 `retention-days` 계획 |

CD003과 CD005는 기본으로 꺼져 있습니다. CD002, CD003, CD004는 patch를 만들지 않습니다. CD005는 비정상 실행을 제한할 뿐 정상 실행 시간을 줄이지 않습니다. CD008은 artifact storage의 보존 기간을 바꾸며 runner minutes를 바꾸지 않습니다. 모든 계획은 검토하고 결과를 측정하기 전까지 가설입니다.

## 지원되는 npm 캐시 예시

CD006은 지원되는 `actions/setup-node@v7` 단계 뒤에 `npm ci`가 오고, 추적 중인 manifest와 lockfile이 있는 좁은 형태를 인식합니다. 계획은 캐시 입력만 추가하며 버전, 설치, 테스트는 그대로 둡니다. 이 예시는 `package.json`의 `packageManager`나 `devEngines.packageManager`에 npm이 선언되지 않은 경우를 가정합니다. npm이 선언되어 있으면 v7이 캐시를 자동으로 켜므로 CI Diet는 중복 캐시를 제안하지 않습니다.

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

계획 명령에서 `--step 1`은 이 YAML 배열의 두 번째 단계를 뜻합니다. checkout이 `0`, setup-node가 `1`입니다. 단계 이름이 아니라 0부터 세는 인덱스입니다. pnpm, Bun, timeout, 보존 기간과 현재 guard는 [플러그인 안내](docs/guide/plugin.md)를 보세요.

## 쓰기 전 검토

흐름은 **scan → preview → human approval → apply → measure**입니다. `ci_diet_plan`을 포함한 모델 도구는 수정안과 plan digest만 미리 보여 주며 승인, 적용, 되돌리기를 할 수 없습니다. 검토 화면에서는 사람이 plan digest 끝자리나 change ID를 입력한 뒤 승인, 적용, 되돌리기를 할 수 있습니다. 로컬 쓰기는 기존 workflow 파일 하나의 지정된 바이트 범위만 고칩니다.

```bash
ci-diet plan --cwd . --rule CD006 --workflow .github/workflows/ci.yml --job test --step 1
ci-diet plans --cwd . --plan PLAN_ID
ci-diet approve --cwd . --plan PLAN_ID --confirm CONFIRMATION
ci-diet apply --cwd . --plan PLAN_ID
ci-diet measure --cwd . --change CHANGE_ID --before-runs 100,101 --after-runs 110,111 --network
ci-diet revert --cwd . --change CHANGE_ID
```

승인은 그 계획 하나에만 유효합니다. 적용은 백업을 만들고 계획된 바이트를 고친 뒤 source, dependency, policy, digest, lock, backup을 확인합니다. 되돌리기는 백업을 복원합니다. CI Diet는 commit, push, deploy, workflow 실행, branch protection 변경, artifact 삭제를 하지 않습니다.

## 측정 결과와 한계

- 측정 전에는 절감을 주장하지 않습니다. 이력이나 workflow 귀속이 불완전하면 발견이 틀릴 수 있습니다.
- dependency cache는 restore와 save 시간을 더할 수 있습니다. 줄이는 설치 시간보다 cache overhead가 클 수 있으니 조건이 같은 cold 실행과 warm 실행을 비교하고 cache 단계도 포함하세요.
- `measure`는 선택한 실제 실행의 소요 시간 차이와 성공률, 재실행률을 비교합니다. 선택한 표본의 비교 결과이며, 수정 때문에 차이가 발생했다고 단정하거나 실제 청구 금액으로 해석할 수는 없습니다.
- Settings 화면은 도구 설정을 저장하고 세션에 묶인 보고서와 계획을 보여줍니다. 스스로 workflow를 최적화하지 않습니다.
- 원본 해시 불일치, 승인 만료, 정책 검사로 수정이 차단될 수 있습니다. 변경을 남기기 전에 보고서, diff, 저장소 자체 검사를 확인하세요.

| 값 | 의미 |
| --- | --- |
| `observedRunnerSeconds` | 수집한 실행에서 관찰한 러너 시간 |
| `modeledRoundedMinutes` | job별 분을 올림한 모델링 값이며 추정치일 뿐입니다 |
| `listPriceUsd` | 내장된 가격 스냅샷 기준의 정가 추정치 |
| `actualBilledUsd` | 실제 청구서를 입증할 수 있을 때까지 `unknown` |

이 값을 따로 보관하므로 모델링한 분이 실제 청구액처럼 보이지 않습니다.

## 문서

| 필요한 내용 | 읽을 문서 |
| --- | --- |
| 설치, 설정, CLI, 검토, 측정 | [플러그인 안내](docs/guide/plugin.md) · [측정 절](docs/guide/plugin.md#measuring-an-applied-change) |
| 규범 제품 설명과 계약 지도 | [사양 색인](docs/spec/README.md) |
| 규칙 guard, 비용 모델, patch, storage | [규칙](docs/spec/rules.md) · [비용 모델](docs/spec/cost-model.md) · [patch 모델](docs/spec/patch-model.md) · [storage](docs/spec/storage.md) |
| 실제 cache overhead 측정 | [2026-10-25 캐시 검토](docs/measurements/2026-10-25-cache-review.md) |

<details>
<summary>소스 버전의 플러그인 기본값, 마이그레이션, 호환성</summary>

새 DSH 프로필은 `preflightEnabled`, `networkEnabled`, `localApplyEnabled`와 CD001, CD002, CD004, CD006, CD008을 켭니다. 일회성 마이그레이션은 `defaultsRevision: 3`를 기록하며, 이후 바꾼 스위치와 규칙 선택은 재시작 뒤에도 유지됩니다. CD003과 CD005는 직접 켜기 전까지 꺼져 있습니다. 상태 경로, 보존 기간, 쿼터, 기존 비용 입력은 보존됩니다.

플러그인은 DSH `>=0.2.1-rc.2` (CI Diet ≥ 0.27.1)을 대상으로 합니다. preflight는 지원하는 배포 명령을 로컬에서 검사하고 해석할 수 없는 셸은 건너뜁니다. CLI에서 이력을 수집하거나 실시간 측정을 하려면 `--network`가 필요합니다. 소스 버전의 DSH 네트워크 스위치는 이력 동기화와 검토 화면의 실시간 측정을 제어합니다. 최신 공개판으로 업데이트하려면 설치 명령에 `@latest`를 쓰고 DSH를 다시 시작하세요.

</details>

## 기여와 라이선스

버그와 범위가 분명한 제안은 [GitHub Issues](https://github.com/0disoft/dsh-ci-diet/issues)에 남겨 주세요. 규칙이나 계약을 바꾸려면 먼저 [플러그인 안내](docs/guide/plugin.md)와 [결정 기록](docs/spec/decisions.md)을 읽어 주세요. 상세 사양과 공개 문서는 영어로 작성합니다.

MIT © Rodisoft
