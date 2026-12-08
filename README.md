# QoimaTwin

Цифровой двойник склада: расчётное ядро (DES, планирование, прогноз), API, конструктор складов и 3D-клиент в одном репозитории.

| Часть | Где | Ответственный |
|---|---|---|
| Расчётное ядро, API, конструктор складов (`/api/v3/warehouses`) | [`backend/`](backend/README.md) | Арман; конструктор — Тилек |
| 3D-клиент V3: склад 144 × 72 м, сравнение двух вариантов (A/B), конструктор, персонал | [`frontend/`](frontend/README.md) | Тилек |
| Общие контракты и фикстуры | [`contracts/`](contracts/README.md) | оба |
| Исходники 3D-моделей (Blender) и пайплайн сборки GLB | `assets/*/blender`, `tools/blender/` | Тилек |

## Запуск

Нужны PowerShell 7, Node.js 22.12+ и [uv](https://docs.astral.sh/uv/) (или готовый `backend/.venv`). Из корня:

```powershell
./dev.ps1
```

Скрипт поднимает API на `http://127.0.0.1:8000`, ждёт его готовности и запускает Vite на `http://127.0.0.1:5173/home-v3.html` (запросы `/api` проксируются). Ctrl+C останавливает оба.

## Проверки

Обе части проверяются в CI: [`backend-ci`](.github/workflows/backend-ci.yml) и [`frontend-ci`](.github/workflows/frontend-ci.yml). Локально:

```powershell
cd backend; uv run ruff check .; uv run mypy app tests; uv run pytest -q
```

```powershell
cd frontend; npm run build; npm run test:smoke
```

`frontend-ci` собирает фронт и открывает каждую V3-страницу сборки (`frontend/tests/v3-pages.spec.ts`). Тесты с тегом `@gpu` на раннере без видеокарты не идут — их гоняем локально через `npm run test:smoke`.

## Честность данных

Демо-сцены V3 — визуальные фикстуры, а не результат расчёта; они так и подписаны. Числа на экранах берутся только из расчёта или контрактов.

## Документы

- ТЗ v2 и приёмка: [01](01_Technical_Specification.md) · [03 3D и replay](03_3D_Scene_and_Replay.md) · [05 приёмка](05_Acceptance_and_Demo.md) · [06 данные и ML](06_Data_ML_and_Feasibility.md) · [07 миграция](07_Scale_Migration_and_Asset_Audit.md) · [08 роботы](08_AI_Robotics_and_Automation.md) · [глоссарий](GLOSSARY.md)
- Интеграция двойника: [docs/TWIN_INTEGRATION.md](docs/TWIN_INTEGRATION.md)
- Материалы защиты 10.11.2026: [docs/defense/2026-11-10](docs/defense/2026-11-10/README.md)
- Прежний README (контекст V2, 72×48 м): [docs/history/README-2026-11-v2.md](docs/history/README-2026-11-v2.md)

Первая версия склада (V2, 72 × 48 м: сцена, модели, Blender-исходники) удалена 2026-12-08; бэкенд-движок, который считает этот склад, пока остаётся у Армана. Скриншоты и отчёты итераций, одноразовые скрипты проверок и полное дерево фронта до объединения лежат в теге `archive/twin-v3-adaptive-2026-12-08`.
