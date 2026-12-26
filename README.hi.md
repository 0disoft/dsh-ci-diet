<p align="center"><img src="docs/assets/readme-banner.svg" alt="CI Diet" width="820"></p>

# CI Diet

[English](README.md) · [한국어](README.ko.md) · [简体中文](README.zh-Hans.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md)

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-ci-diet"><img src="https://img.shields.io/npm/v/dsh-ci-diet.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license: MIT"></a>
  <a href="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml"><img src="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

GitHub Actions workflows और run history का विश्लेषण करके अनावश्यक runner उपयोग पहचानें और समीक्षा योग्य YAML patches तैयार करें।

CI Diet एक alpha CLI और DeepSeek Harness (DSH) plugin है। यह workflow definitions को offline scan करता है और network access चालू होने पर `gh` CLI के माध्यम से GitHub Actions history पढ़ता है। यह findings और सीमित YAML edits तैयार करता है, और workflows को अपने-आप नहीं बदलता।

## Features

- **Static और history analysis**: `.github/workflows` को offline scan करता है और ज़रूरत पड़ने पर read-only `gh` API requests से runs और jobs sync करता है।
- **Approval-gated YAML patches**: byte-range edits (`CD001`, `CD005`, `CD006`, `CD008`) का preview दिखाता है, digests और backups जाँचता है, और लिखने से पहले मानव स्वीकृति माँगता है।
- **Before/after measurement**: चुने गए workflow runs की तुलना (`measure`, `compare`) करता है और observed runner seconds को modeled estimates से अलग रखता है।
- **PR और portfolio workflows**: Git commit diffs में नए candidates जाँचता है (`pr-check`), कई checkouts की तुलना करता है (`portfolio`), आवधिक digests बनाता है (`digest`), और GitHub usage CSVs को offline मिलाता है (`billing reconcile`)।
- **DSH integration**: `ci_diet_*` model tools के साथ **Settings → CI Diet** और **CI Diet समीक्षा** screens register करता है।

## Install

Node `^22.19.0 || >=24.0.0` आवश्यक है। DSH plugin के लिए DSH `>=0.2.1-rc.2` आवश्यक है।

```bash
npm install --global dsh-ci-diet@latest
ci-diet --version
dsh plugin --profile web add dsh-ci-diet@latest
dsh --profile web
```

Plugin DSH tools (`ci_diet_scan`, `ci_diet_sync`, `ci_diet_report`, `ci_diet_prune`, `ci_diet_plan`) और **Settings → CI Diet** तथा **CI Diet समीक्षा** register करता है। Package install करने से repositories scan नहीं होतीं और workflows नहीं बदलते। Global CLI install न हो तो `ci-diet` की जगह `npx dsh-ci-diet@latest` इस्तेमाल करें।

## Quick start

लक्षित repository से चलाएँ। `scan` offline चलता है और report सहेजता है। `sync --network` authenticated `gh` CLI से read-only GitHub API requests के ज़रिए हाल के runs और jobs लाता है।

```bash
ci-diet scan --cwd .
gh auth status
ci-diet sync --cwd . --network
ci-diet report --cwd .
ci-diet report --cwd . --format html --out report.html
```

`gh` को Actions runs और jobs पढ़ने की अनुमति चाहिए; write access आवश्यक नहीं है। HTML report एक self-contained file है जिसमें inline CSS है, कोई script नहीं है और कोई बाहरी request नहीं होती। DSH में `ci_diet_scan` और `ci_diet_sync` दोनों निर्धारित state directory में report सहेजते हैं।

![CI Diet flow: scan, preview, human approval, apply, measure](docs/assets/workflow.svg)

## Patch workflow

बदलाव **scan → preview → approve → apply → measure** क्रम में होते हैं। `ci_diet_plan` सहित DSH model tools केवल edits का preview और plan digest बनाते हैं; वे approve, apply या revert नहीं कर सकते। Approve, apply और revert CLI या **CI Diet समीक्षा** screen से plan digest के अंतिम भाग या change ID के साथ होते हैं।

```bash
ci-diet plan --cwd . --rule CD006 --workflow .github/workflows/ci.yml --job test --step 1
ci-diet plans --cwd . --plan PLAN_ID
ci-diet approve --cwd . --plan PLAN_ID --confirm CONFIRMATION
ci-diet apply --cwd . --plan PLAN_ID
ci-diet measure --cwd . --change CHANGE_ID --before-runs 100,101 --after-runs 110,111 --network
ci-diet revert --cwd . --change CHANGE_ID
```

प्रत्येक स्वीकृति केवल एक plan digest के लिए मान्य होती है। `apply` backup बनाता है, एक मौजूदा workflow file की केवल निर्धारित byte range बदलता है, और source hash, dependency hashes, policy, digest, lock और backup की जाँच करता है। `revert` backup बहाल करता है। CI Diet commit, push, deploy, workflow dispatch, branch protection बदलाव या artifact deletion नहीं करता।

## Rules

<p align="center">
  <img src="docs/assets/settings-preview.png" alt="DSH में CI Diet settings screen" width="820">
</p>
<p align="center"><sub>DSH में Settings → CI Diet।</sub></p>

| नियम | डिफ़ॉल्ट | लक्ष्य | आउटपुट |
| --- | --- | --- | --- |
| `CD001` | चालू | नए commits से अप्रचलित PR runs | `concurrency` patch plan |
| `CD002` | चालू | overlapping या duplicate triggers | explanation |
| `CD003` | बंद | docs-only बदलावों पर भारी checks | explanation |
| `CD004` | चालू | बड़े, statically resolvable matrices | review note |
| `CD005` | बंद | बिना timeout वाले jobs | `timeout-minutes` patch plan |
| `CD006` | चालू | बिना explicit cache वाले समर्थित npm, pnpm या Bun frozen installs | download-cache patch plan |
| `CD008` | चालू | आवश्यकता से लंबी artifact retention | `retention-days` patch plan (human attestation के साथ) |

- `CD003` और `CD005` डिफ़ॉल्ट रूप से बंद हैं।
- `CD002`, `CD003` और `CD004` केवल report के लिए हैं और patches नहीं बनाते।
- `CD005` सामान्य execution को छोटा करने के बजाय असामान्य runs को सीमित करता है।
- `CD008` runner minutes नहीं, artifact storage retention बदलता है।
- अतिरिक्त advisory नियम `CD009` (cache समीक्षा) और `CD010` (retries) `ci-diet review cache` और `ci-diet report --focus retries` से उपलब्ध हैं।

## Example patch (CD006)

Tracked manifest और lockfile के साथ समर्थित `actions/setup-node@v3`–`@v7` और `npm ci` (जब `packageManager` या `devEngines.packageManager` में npm घोषित न हो) के लिए `CD006` केवल cache inputs जोड़ता है:

**पहले**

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

**बाद में**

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

`--step 1` zero-based YAML array index है (`checkout` `0` है, `setup-node` `1` है)। pnpm, Bun और guard शर्तों के लिए [plugin guide](docs/guide/plugin.md) और [rule specification](docs/spec/rules.md#cd006-npmpnpmbun-download-cache) देखें।

## Common commands

जिस repository का विश्लेषण करना है, वहाँ से चलाएँ। `--network` न देने पर commands local state का उपयोग करती हैं। सभी विकल्पों के लिए [plugin guide](docs/guide/plugin.md#local-optimization-review) देखें।

```bash
ci-diet analyze
ci-diet review list --goal quick-wins
ci-diet review cache
ci-diet review dashboard
ci-diet next --limit 5
ci-diet review rules
ci-diet impact --period monthly
```

| कार्य | कमांड |
| --- | --- |
| पर्यावरण जाँचें | `ci-diet doctor` (offline) या `ci-diet doctor --network` (`gh` auth जाँच) |
| PR में नई findings जाँचें | `ci-diet pr-check --base origin/main --head HEAD` ([गाइड](docs/guide/plugin.md#checking-prs-for-new-workflow-candidates)) |
| संग्रह का ऑफ़लाइन पूर्वावलोकन | `ci-diet portfolio --preview --profile portfolio.json` |
| Repositories की तुलना करें | `ci-diet portfolio --profile portfolio.json --network` ([गाइड](docs/guide/plugin.md#comparing-multiple-repositories)) |
| साप्ताहिक digest बनाएँ | `ci-diet digest --checkout . --period weekly --network` ([गाइड](docs/guide/plugin.md#scheduled-optimization-digests)) |
| Findings और rule quality देखें | `ci-diet review list` से निर्णय दर्ज करें, प्रविष्टियाँ छिपाएँ, patch history और rule quality देखें ([गाइड](docs/guide/plugin.md#reviewing-findings-and-rule-quality)) |
| GitHub usage CSV मिलाएँ | `ci-diet billing reconcile --help` ([गाइड](docs/guide/plugin.md#reconcile-github-usage-offline)) |
| लागू बदलाव मापें | `ci-diet measure --change CHANGE_ID --suggest` या `--saved` ([गाइड](docs/guide/plugin.md#measuring-an-applied-change)) |
| समेकित JSON निर्यात करें | `ci-diet report --contract summary-v1` ([गाइड](docs/guide/plugin.md#json-export-contract-v1)) |

## Measurement and limitations

- वास्तविक runs पर माप से पहले findings और plans अनुमान मात्र हैं। अधूरी history या workflow attribution से गलत परिणाम आ सकते हैं।
- Dependency caching में restore और save steps जुड़ते हैं जो install समय से अधिक हो सकते हैं; cache steps सहित समान cold और warm runs की तुलना करें।
- `measure` केवल चुने गए samples के observed runner-time अंतर, success rates और rerun rates दिखाता है। यह कारण सिद्ध नहीं करता और न ही वास्तविक बिल की नकल करता है।
- Source hash mismatch, समाप्त स्वीकृति और policy जाँचें हल होने तक writes को रोकती हैं।

| मीट्रिक | अर्थ |
| --- | --- |
| `observedRunnerSeconds` | संग्रहित runs में देखा गया runner समय |
| `modeledRoundedMinutes` | प्रति job ऊपर की ओर round किए गए मिनट (अनुमान) |
| `listPriceUsd` | कॉन्फ़िगर या bundled pricing snapshot से list-price अनुमान |
| `actualBilledUsd` | billing data से सत्यापन तक `unknown` |

## Default DSH configuration

- **Switches**: `preflightEnabled`, `networkEnabled` और `localApplyEnabled` चालू हैं; `preflightBlocking` और `billingUsage` बंद हैं।
- **Rules**: `CD001`, `CD002`, `CD004`, `CD006` और `CD008` चालू हैं; `CD003` और `CD005` स्पष्ट रूप से चालू करने तक बंद हैं।
- **Preflight**: stateless DSH bash tool में समर्थित deployment commands की स्थानीय जाँच करता है और अपरिचित shells को छोड़ देता है।
- **Network**: CLI में GitHub API calls के लिए `--network` आवश्यक है। DSH में `networkEnabled` review screen से history sync और live measurements को नियंत्रित करता है।
- **Updates**: `@latest` के साथ install commands दोबारा चलाएँ और DSH restart करें।

## Build from source

Repository root से Bun द्वारा CLI और plugin tarball build करें, और `<version>` को `package.json` के version से बदलें:

```bash
bun install --frozen-lockfile
bun run build
node dist/cli/index.js --version
npm pack --ignore-scripts
dsh plugin --profile web add ./dsh-ci-diet-<version>.tgz
```

ऊपर दिए गए CLI commands को source build के साथ चलाने के लिए लक्षित repository directory से `ci-diet` की जगह `node /path/to/dsh-ci-diet/dist/cli/index.js` चलाएँ।

## Documentation

| विषय | दस्तावेज़ |
| --- | --- |
| Install, settings, CLI, review और measurement | [Plugin guide](docs/guide/plugin.md) · [Measurement](docs/guide/plugin.md#measuring-an-applied-change) |
| उत्पाद दायरा और contract map | [Specification index](docs/spec/README.md) |
| Rules, cost model, patches और storage | [Rules](docs/spec/rules.md) · [Cost model](docs/spec/cost-model.md) · [Patch model](docs/spec/patch-model.md) · [Storage](docs/spec/storage.md) |
| Cache-overhead measurement उदाहरण | [2026-10-25 cache review](docs/measurements/2026-10-25-cache-review.md) |
| Release इतिहास | [Changelog](CHANGELOG.md) |

## Contributing and license

Bug reports और स्पष्ट प्रस्ताव [GitHub Issues](https://github.com/0disoft/dsh-ci-diet/issues) में दर्ज करें। Rules या contracts बदलने से पहले [plugin guide](docs/guide/plugin.md) और [architecture decisions](docs/spec/decisions.md) पढ़ें। विस्तृत specifications और सार्वजनिक दस्तावेज़ English में रखे जाते हैं।

MIT © Rodisoft
