<p align="center"><img src="docs/assets/readme-banner.svg" alt="CI Diet" width="820"></p>

# CI Diet

[English](README.md) · [한국어](README.ko.md) · [简体中文](README.zh-Hans.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md)

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-ci-diet"><img src="https://img.shields.io/npm/v/dsh-ci-diet.svg" alt="version npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="licence : MIT"></a>
  <a href="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml"><img src="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

Analysez les workflows et l’historique d’exécution GitHub Actions pour repérer l’utilisation superflue des runners et préparer des correctifs YAML vérifiables.

CI Diet est une CLI et un plugin DeepSeek Harness (DSH) en phase alpha. Il analyse les définitions de workflow hors ligne et, lorsque l’accès réseau est activé, lit l’historique GitHub Actions via la CLI `gh`. Il présente des constats et prépare des modifications YAML ciblées sans modifier les workflows automatiquement.

## Fonctionnalités

- **Analyse statique et historique** : analyse `.github/workflows` hors ligne et synchronise en option les exécutions et jobs via des requêtes API `gh` en lecture seule.
- **Correctifs YAML soumis à approbation** : prévisualise des modifications par plages d’octets (`CD001`, `CD005`, `CD006`, `CD008`), vérifie les empreintes et sauvegardes, et exige une approbation humaine avant d’écrire.
- **Mesure avant/après** : compare des exécutions sélectionnées (`measure`, `compare`) et distingue les secondes runner observées des estimations modélisées.
- **Flux PR et portefeuille** : examine les diffs Git pour repérer de nouveaux candidats (`pr-check`), compare plusieurs dépôts (`portfolio`), génère des bilans périodiques (`digest`) et rapproche hors ligne des CSV de consommation GitHub (`billing reconcile`).
- **Intégration DSH** : enregistre les outils de modèle `ci_diet_*` ainsi que les écrans **Settings → CI Diet** et **Revue CI Diet**.

## Installation

Requiert Node `^22.19.0 || >=24.0.0`. Le plugin DSH requiert DSH `>=0.2.1-rc.2`.

```bash
npm install --global dsh-ci-diet@latest
ci-diet --version
dsh plugin --profile web add dsh-ci-diet@latest
dsh --profile web
```

Le plugin enregistre les outils DSH (`ci_diet_scan`, `ci_diet_sync`, `ci_diet_report`, `ci_diet_prune`, `ci_diet_plan`) ainsi que **Settings → CI Diet** et **Revue CI Diet**. L’installation du paquet ne lance aucune analyse et ne modifie aucun workflow. Sans installation globale de la CLI, utilisez `npx dsh-ci-diet@latest` à la place de `ci-diet`.

## Démarrage rapide

Exécutez depuis le dépôt cible. `scan` fonctionne hors ligne et enregistre un rapport. `sync --network` récupère les exécutions et jobs récents via la CLI `gh` authentifiée à l’aide de requêtes API GitHub en lecture seule.

```bash
ci-diet scan --cwd .
gh auth status
ci-diet sync --cwd . --network
ci-diet report --cwd .
ci-diet report --cwd . --format html --out report.html
```

`gh` a besoin d’un accès en lecture aux exécutions et jobs Actions ; aucun droit d’écriture n’est requis. Le rapport HTML est un fichier autonome avec CSS inline, sans scripts ni requêtes externes. Dans DSH, `ci_diet_scan` et `ci_diet_sync` enregistrent les rapports dans le répertoire d’état configuré.

![Flux CI Diet : scan, preview, approbation humaine, apply et measure](docs/assets/workflow.svg)

## Flux de correctifs

Les changements suivent l’ordre **analyser → prévisualiser → approuver → appliquer → mesurer**. Les outils de modèle DSH (dont `ci_diet_plan`) peuvent uniquement prévisualiser les modifications et calculer le digest du plan ; ils ne peuvent ni approuver, ni appliquer, ni annuler. L’approbation, l’application et l’annulation s’effectuent via la CLI ou **Revue CI Diet** avec le suffixe du digest ou le change ID.

```bash
ci-diet plan --cwd . --rule CD006 --workflow .github/workflows/ci.yml --job test --step 1
ci-diet plans --cwd . --plan PLAN_ID
ci-diet approve --cwd . --plan PLAN_ID --confirm CONFIRMATION
ci-diet apply --cwd . --plan PLAN_ID
ci-diet measure --cwd . --change CHANGE_ID --before-runs 100,101 --after-runs 110,111 --network
ci-diet revert --cwd . --change CHANGE_ID
```

Chaque approbation autorise un seul digest de plan. `apply` crée une sauvegarde, modifie uniquement la plage d’octets prévue dans un workflow existant, et vérifie les empreintes source et dépendances, la politique, le digest, le verrou et l’intégrité de la sauvegarde. `revert` restaure la sauvegarde. CI Diet ne fait ni commit, ni push, ni deploy, ne déclenche pas de workflow, ne modifie pas branch protection et ne supprime pas d’artifacts.

## Règles

<p align="center">
  <img src="docs/assets/settings-preview.png" alt="Écran de réglages CI Diet dans DSH" width="820">
</p>
<p align="center"><sub>Settings → CI Diet dans DSH.</sub></p>

| Règle | Par défaut | Cible | Sortie |
| --- | --- | --- | --- |
| `CD001` | active | Exécutions PR remplacées par des commits plus récents | Plan de correctif `concurrency` |
| `CD002` | active | Déclencheurs qui se chevauchent ou font doublon | Explication |
| `CD003` | désactivée | Contrôles lourds sur des changements limités à la documentation | Explication |
| `CD004` | active | Matrices volumineuses résolubles statiquement | Note de revue |
| `CD005` | désactivée | Jobs sans timeout | Plan de correctif `timeout-minutes` |
| `CD006` | active | Installations frozen npm, pnpm ou Bun prises en charge sans cache explicite | Plan de correctif de cache de téléchargement |
| `CD008` | active | Rétention d’artifacts plus longue que nécessaire | Plan de correctif `retention-days` (avec attestation humaine) |

- `CD003` et `CD005` sont désactivées par défaut.
- `CD002`, `CD003` et `CD004` sont uniquement informatives et ne génèrent pas de correctif.
- `CD005` borne les exécutions bloquées plutôt que de raccourcir l’exécution normale.
- `CD008` modifie la rétention du stockage d’artifacts, pas les minutes runner.
- Les règles consultatives complémentaires `CD009` (revue de cache) et `CD010` (relances) sont accessibles via `ci-diet review cache` et `ci-diet report --focus retries`.

## Exemple de correctif (CD006)

Pour une étape `actions/setup-node@v3`–`@v7` prise en charge suivie de `npm ci` avec un manifest et un lockfile suivis (et sans déclaration npm dans `packageManager` ni dans `devEngines.packageManager`), `CD006` ajoute uniquement les paramètres de cache :

**Avant**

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

**Après**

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

`--step 1` correspond à l’index commençant à zéro dans le tableau YAML (`checkout` vaut `0`, `setup-node` vaut `1`). Consultez le [guide du plugin](docs/guide/plugin.md) et la [spécification des règles](docs/spec/rules.md#cd006-npmpnpmbun-download-cache) pour pnpm, Bun et les conditions de garde.

## Commandes courantes

Exécutez depuis le dépôt à analyser. Les commandes utilisent l’état local sauf si `--network` est indiqué. Consultez le [guide du plugin](docs/guide/plugin.md#local-optimization-review) pour toutes les options.

```bash
ci-diet analyze
ci-diet review list --goal quick-wins
ci-diet review cache
ci-diet review dashboard
ci-diet next --limit 5
ci-diet review rules
ci-diet impact --period monthly
```

| Tâche | Commande |
| --- | --- |
| Vérifier l’environnement | `ci-diet doctor` (hors ligne) ou `ci-diet doctor --network` (vérifie l’authentification `gh`) |
| Contrôler une PR | `ci-diet pr-check --base origin/main --head HEAD` ([guide](docs/guide/plugin.md#checking-prs-for-new-workflow-candidates)) |
| Prévisualiser la collecte hors ligne | `ci-diet portfolio --preview --profile portfolio.json` |
| Comparer des dépôts | `ci-diet portfolio --profile portfolio.json --network` ([guide](docs/guide/plugin.md#comparing-multiple-repositories)) |
| Générer un bilan hebdomadaire | `ci-diet digest --checkout . --period weekly --network` ([guide](docs/guide/plugin.md#scheduled-optimization-digests)) |
| Examiner constats et qualité des règles | `ci-diet review list` pour enregistrer les verdicts, masquer des entrées, suivre l’historique des correctifs et vérifier la qualité ([guide](docs/guide/plugin.md#reviewing-findings-and-rule-quality)) |
| Rapprocher un CSV GitHub | `ci-diet billing reconcile --help` ([guide](docs/guide/plugin.md#reconcile-github-usage-offline)) |
| Mesurer un changement appliqué | `ci-diet measure --change CHANGE_ID --suggest` ou `--saved` ([guide](docs/guide/plugin.md#measuring-an-applied-change)) |
| Exporter un JSON agrégé | `ci-diet report --contract summary-v1` ([guide](docs/guide/plugin.md#json-export-contract-v1)) |

## Mesures et limites

- Les constats et plans restent des estimations tant qu’ils ne sont pas mesurés sur des exécutions réelles. Un historique ou une attribution de workflow incomplet peut fausser les résultats.
- La mise en cache des dépendances ajoute des étapes restore et save pouvant dépasser le temps d’installation ; comparez des exécutions cold et warm équivalentes en incluant les étapes de cache.
- `measure` rapporte les écarts de temps runner observés, taux de succès et taux de relance uniquement pour les échantillons sélectionnés. Il n’établit pas de causalité et ne reproduit pas une facture.
- Une empreinte source divergente, une approbation expirée ou un contrôle de politique bloque l’écriture jusqu’à résolution.

| Indicateur | Signification |
| --- | --- |
| `observedRunnerSeconds` | Temps runner observé sur les exécutions collectées |
| `modeledRoundedMinutes` | Minutes par job arrondies à l’entier supérieur (estimation) |
| `listPriceUsd` | Estimation au prix catalogue à partir de l’instantané configuré ou inclus |
| `actualBilledUsd` | `unknown` tant que non vérifié sur des données de facturation |

## Configuration DSH par défaut

- **Options** : `preflightEnabled`, `networkEnabled` et `localApplyEnabled` sont activées ; `preflightBlocking` et `billingUsage` sont désactivées.
- **Règles** : `CD001`, `CD002`, `CD004`, `CD006` et `CD008` sont activées ; `CD003` et `CD005` restent désactivées jusqu’à activation explicite.
- **Preflight** : vérifie localement les commandes de déploiement prises en charge dans l’outil bash sans état de DSH et ignore les shells non reconnus.
- **Réseau** : la CLI exige `--network` pour les appels API GitHub. Dans DSH, `networkEnabled` contrôle la synchronisation de l’historique et les mesures en direct depuis la vue de revue.
- **Mises à jour** : relancez les commandes d’installation avec `@latest`, puis redémarrez DSH.

## Compiler depuis les sources

Compilez la CLI et l’archive du plugin avec Bun depuis la racine du dépôt, en remplaçant `<version>` par la version de `package.json` :

```bash
bun install --frozen-lockfile
bun run build
node dist/cli/index.js --version
npm pack --ignore-scripts
dsh plugin --profile web add ./dsh-ci-diet-<version>.tgz
```

Pour exécuter les commandes CLI ci-dessus avec la version compilée, appelez `node /chemin/vers/dsh-ci-diet/dist/cli/index.js` à la place de `ci-diet` depuis le répertoire du dépôt cible.

## Documentation

| Sujet | Document |
| --- | --- |
| Installation, réglages, CLI, revue et mesure | [Guide du plugin](docs/guide/plugin.md) · [Mesure](docs/guide/plugin.md#measuring-an-applied-change) |
| Périmètre produit et carte des contrats | [Index de spécification](docs/spec/README.md) |
| Règles, modèle de coût, correctifs et stockage | [Règles](docs/spec/rules.md) · [Modèle de coût](docs/spec/cost-model.md) · [Modèle de correctif](docs/spec/patch-model.md) · [Stockage](docs/spec/storage.md) |
| Exemple de mesure du coût de cache | [Revue du cache du 2026-10-25](docs/measurements/2026-10-25-cache-review.md) |
| Historique des versions | [Journal des modifications](CHANGELOG.md) |

## Contribution et licence

Signalez les bugs ou proposez des évolutions ciblées dans [GitHub Issues](https://github.com/0disoft/dsh-ci-diet/issues). Avant de proposer des changements de règles ou de contrats, consultez le [guide du plugin](docs/guide/plugin.md) et les [décisions d’architecture](docs/spec/decisions.md). Les spécifications détaillées et la documentation publique sont maintenues en anglais.

MIT © Rodisoft
