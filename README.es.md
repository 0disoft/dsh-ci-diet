<p align="center"><img src="docs/assets/readme-banner.svg" alt="CI Diet" width="820"></p>

# CI Diet

[English](README.md) · [한국어](README.ko.md) · [简体中文](README.zh-Hans.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md)

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-ci-diet"><img src="https://img.shields.io/npm/v/dsh-ci-diet.svg" alt="versión de npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="licencia: MIT"></a>
  <a href="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml"><img src="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

Analiza workflows e historial de ejecuciones de GitHub Actions para detectar uso innecesario de runners y preparar parches YAML revisables.

CI Diet es una CLI y un plugin de DeepSeek Harness (DSH) en fase alpha. Escanea definiciones de workflow sin conexión y, cuando el acceso a red está habilitado, lee el historial de GitHub Actions mediante la CLI `gh`. Muestra hallazgos y genera cambios YAML acotados sin modificar workflows automáticamente.

## Características

- **Análisis estático y de historial**: escanea `.github/workflows` sin conexión y sincroniza ejecuciones y jobs de forma opcional mediante peticiones de solo lectura a la API con `gh`.
- **Parches YAML sujetos a aprobación**: previsualiza cambios por rangos de bytes (`CD001`, `CD005`, `CD006`, `CD008`), verifica resúmenes y copias de seguridad, y exige aprobación humana antes de escribir.
- **Medición antes y después**: compara ejecuciones seleccionadas (`measure`, `compare`) y mantiene separados los segundos de runner observados de las estimaciones modeladas.
- **Flujos de PR y cartera**: comprueba diffs de commits Git en busca de nuevos candidatos (`pr-check`), compara múltiples repositorios (`portfolio`), genera resúmenes periódicos (`digest`) y concilia CSV de uso de GitHub sin conexión (`billing reconcile`).
- **Integración con DSH**: registra herramientas de modelo `ci_diet_*` junto con las vistas **Settings → CI Diet** y **Revisión de CI Diet**.

## Instalación

Requiere Node `^22.19.0 || >=24.0.0`. El plugin de DSH requiere DSH `>=0.2.1-rc.2`.

```bash
npm install --global dsh-ci-diet@latest
ci-diet --version
dsh plugin --profile web add dsh-ci-diet@latest
dsh --profile web
```

El plugin registra las herramientas de DSH (`ci_diet_scan`, `ci_diet_sync`, `ci_diet_report`, `ci_diet_prune`, `ci_diet_plan`) junto con **Settings → CI Diet** y **Revisión de CI Diet**. Instalar el paquete no escanea repositorios ni modifica workflows. Si no instalas la CLI de forma global, usa `npx dsh-ci-diet@latest` en lugar de `ci-diet`.

## Inicio rápido

Ejecuta desde el repositorio objetivo. `scan` funciona sin conexión y guarda un informe. `sync --network` obtiene ejecuciones y jobs recientes a través de la CLI `gh` autenticada mediante peticiones de solo lectura a la API de GitHub.

```bash
ci-diet scan --cwd .
gh auth status
ci-diet sync --cwd . --network
ci-diet report --cwd .
ci-diet report --cwd . --format html --out report.html
```

`gh` necesita permiso de lectura sobre ejecuciones y jobs de Actions; no requiere acceso de escritura. El informe HTML es un único archivo autónomo con CSS inline, sin scripts ni peticiones externas. En DSH, tanto `ci_diet_scan` como `ci_diet_sync` guardan informes en el directorio de estado configurado.

![Flujo de CI Diet: scan, preview, aprobación humana, apply y measure](docs/assets/workflow.svg)

## Flujo de parches

Los cambios siguen el orden **escanear → previsualizar → aprobar → aplicar → medir**. Las herramientas de modelo de DSH (incluida `ci_diet_plan`) solo pueden previsualizar cambios y calcular el digest del plan; no pueden aprobar, aplicar ni revertir. La aprobación, la aplicación y la reversión se realizan desde la CLI o **Revisión de CI Diet** usando el sufijo del digest del plan o el change ID.

```bash
ci-diet plan --cwd . --rule CD006 --workflow .github/workflows/ci.yml --job test --step 1
ci-diet plans --cwd . --plan PLAN_ID
ci-diet approve --cwd . --plan PLAN_ID --confirm CONFIRMATION
ci-diet apply --cwd . --plan PLAN_ID
ci-diet measure --cwd . --change CHANGE_ID --before-runs 100,101 --after-runs 110,111 --network
ci-diet revert --cwd . --change CHANGE_ID
```

Cada aprobación autoriza un único digest de plan. `apply` crea una copia de seguridad, modifica solo el rango de bytes planificado en un workflow existente y comprueba los hashes de origen y dependencias, la política, el digest, el bloqueo y la integridad de la copia. `revert` restaura la copia de seguridad. CI Diet no hace commit, push ni deploy, no ejecuta workflows, no modifica branch protection ni borra artifacts.

## Reglas

<p align="center">
  <img src="docs/assets/settings-preview.png" alt="Pantalla de configuración de CI Diet en DSH" width="820">
</p>
<p align="center"><sub>Settings → CI Diet en DSH.</sub></p>

| Regla | Por defecto | Objetivo | Salida |
| --- | --- | --- | --- |
| `CD001` | activa | Ejecuciones de PR sustituidas por commits más recientes | Plan de parche `concurrency` |
| `CD002` | activa | Triggers solapados o duplicados | Explicación |
| `CD003` | desactivada | Comprobaciones pesadas en cambios solo de documentación | Explicación |
| `CD004` | activa | Matrices grandes resolubles estáticamente | Nota de revisión |
| `CD005` | desactivada | Jobs sin timeout | Plan de parche `timeout-minutes` |
| `CD006` | activa | Instalaciones frozen compatibles de npm, pnpm o Bun sin caché explícita | Plan de parche de caché de descargas |
| `CD008` | activa | Retención de artifacts mayor de la necesaria | Plan de parche `retention-days` (con confirmación humana) |

- `CD003` y `CD005` están desactivadas por defecto.
- `CD002`, `CD003` y `CD004` son solo de informe y no generan parches.
- `CD005` limita jobs bloqueados en lugar de acortar ejecuciones normales.
- `CD008` cambia la retención de almacenamiento de artifacts, no los minutos de runner.
- Las reglas informativas adicionales `CD009` (revisión de caché) y `CD010` (reintentos) están disponibles con `ci-diet review cache` y `ci-diet report --focus retries`.

## Ejemplo de parche (CD006)

Para un paso compatible `actions/setup-node@v3`–`@v7` seguido de `npm ci` con un manifest y lockfile rastreados (y sin declaración de npm en `packageManager` ni en `devEngines.packageManager`), `CD006` solo añade las entradas de caché:

**Antes**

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

**Después**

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

`--step 1` es el índice basado en cero del array YAML (`checkout` es `0` y `setup-node` es `1`). Consulta la [guía del plugin](docs/guide/plugin.md) y la [especificación de reglas](docs/spec/rules.md#cd006-npmpnpmbun-download-cache) para pnpm, Bun y las condiciones de protección.

## Comandos comunes

Ejecuta desde el repositorio que quieres analizar. Los comandos usan estado local salvo que se indique `--network`. Consulta la [guía del plugin](docs/guide/plugin.md#local-optimization-review) para todas las opciones.

```bash
ci-diet analyze
ci-diet review list --goal quick-wins
ci-diet review cache
ci-diet review dashboard
ci-diet next --limit 5
ci-diet review rules
ci-diet impact --period monthly
```

| Tarea | Comando |
| --- | --- |
| Comprobar entorno | `ci-diet doctor` (sin conexión) o `ci-diet doctor --network` (verifica autenticación de `gh`) |
| Revisar nuevos hallazgos en un PR | `ci-diet pr-check --base origin/main --head HEAD` ([guía](docs/guide/plugin.md#checking-prs-for-new-workflow-candidates)) |
| Previsualizar la recopilación sin conexión | `ci-diet portfolio --preview --profile portfolio.json` |
| Comparar repositorios | `ci-diet portfolio --profile portfolio.json --network` ([guía](docs/guide/plugin.md#comparing-multiple-repositories)) |
| Generar resumen semanal | `ci-diet digest --checkout . --period weekly --network` ([guía](docs/guide/plugin.md#scheduled-optimization-digests)) |
| Revisar hallazgos y calidad de reglas | `ci-diet review list` para registrar decisiones, ocultar entradas, seguir el historial de parches y revisar calidad ([guía](docs/guide/plugin.md#reviewing-findings-and-rule-quality)) |
| Conciliar CSV de uso de GitHub | `ci-diet billing reconcile --help` ([guía](docs/guide/plugin.md#reconcile-github-usage-offline)) |
| Medir un cambio aplicado | `ci-diet measure --change CHANGE_ID --suggest` o `--saved` ([guía](docs/guide/plugin.md#measuring-an-applied-change)) |
| Exportar JSON agregado | `ci-diet report --contract summary-v1` ([guía](docs/guide/plugin.md#json-export-contract-v1)) |

## Mediciones y limitaciones

- Los hallazgos y planes son estimaciones hasta que se miden en ejecuciones reales. Un historial o atribución de workflow incompletos pueden producir resultados inexactos.
- La caché de dependencias añade pasos de restore y save que pueden superar el tiempo de instalación; compara ejecuciones cold y warm equivalentes incluyendo los pasos de caché.
- `measure` informa diferencias observadas de tiempo de runner, tasas de éxito y reintentos solo para las muestras seleccionadas. No establece causalidad ni reproduce una factura.
- Los desajustes de hash de origen, las aprobaciones caducadas y las comprobaciones de política bloquean la escritura hasta resolverse.

| Métrica | Significado |
| --- | --- |
| `observedRunnerSeconds` | Tiempo de runner observado en las ejecuciones recopiladas |
| `modeledRoundedMinutes` | Minutos por job redondeados hacia arriba (estimación) |
| `listPriceUsd` | Estimación de precio de lista según la instantánea configurada o incluida |
| `actualBilledUsd` | `unknown` hasta verificarlo con datos de facturación |

## Configuración predeterminada de DSH

- **Interruptores**: `preflightEnabled`, `networkEnabled` y `localApplyEnabled` están activados; `preflightBlocking` y `billingUsage` están desactivados.
- **Reglas**: `CD001`, `CD002`, `CD004`, `CD006` y `CD008` están activadas; `CD003` y `CD005` permanecen desactivadas hasta activarlas explícitamente.
- **Preflight**: comprueba localmente comandos de despliegue compatibles en la herramienta bash sin estado de DSH y omite shells no reconocidos.
- **Red**: la CLI requiere `--network` para llamar a la API de GitHub. En DSH, `networkEnabled` controla la sincronización de historial y las mediciones en vivo desde la vista de revisión.
- **Actualizaciones**: vuelve a ejecutar los comandos de instalación con `@latest` y reinicia DSH.

## Compilar desde el código fuente

Compila la CLI y el paquete del plugin con Bun desde la raíz del repositorio, sustituyendo `<version>` por la versión de `package.json`:

```bash
bun install --frozen-lockfile
bun run build
node dist/cli/index.js --version
npm pack --ignore-scripts
dsh plugin --profile web add ./dsh-ci-diet-<version>.tgz
```

Para ejecutar los comandos anteriores de la CLI con la compilación desde el código fuente, invoca `node /ruta/a/dsh-ci-diet/dist/cli/index.js` en lugar de `ci-diet` desde el directorio del repositorio objetivo.

## Documentación

| Tema | Documento |
| --- | --- |
| Instalación, ajustes, CLI, revisión y medición | [Guía del plugin](docs/guide/plugin.md) · [Medición](docs/guide/plugin.md#measuring-an-applied-change) |
| Alcance del producto y mapa de contratos | [Índice de especificación](docs/spec/README.md) |
| Reglas, modelo de coste, parches y almacenamiento | [Reglas](docs/spec/rules.md) · [Modelo de coste](docs/spec/cost-model.md) · [Modelo de parche](docs/spec/patch-model.md) · [Almacenamiento](docs/spec/storage.md) |
| Ejemplo de medición de overhead de caché | [Revisión de caché del 2026-10-25](docs/measurements/2026-10-25-cache-review.md) |
| Historial de versiones | [Registro de cambios](CHANGELOG.md) |

## Contribuir y licencia

Informa de errores o envía propuestas acotadas en [GitHub Issues](https://github.com/0disoft/dsh-ci-diet/issues). Antes de proponer cambios en reglas o contratos, revisa la [guía del plugin](docs/guide/plugin.md) y las [decisiones de arquitectura](docs/spec/decisions.md). Las especificaciones detalladas y la documentación pública se mantienen en inglés.

MIT © Rodisoft
