# QoimaTwin frontend (V3)

TypeScript + Vite + Three.js. Склад 144 × 72 м: главная страница, сравнение двух вариантов
склада (A/B), конструктор, персонал и стенды моделей. Корень `/` переадресует на `home-v3.html`.

| Страница | Что это |
|---|---|
| `home-v3.html` | Главная, навигация по разделам |
| `twin-v3.html` | Сравнение двух вариантов склада (A/B). `?run=<run_id>` — режим «Расчёт»: прогон V3-координатора из `/api/v3/coordinator-runs`, см. `docs/v3/p0-2-coordinator-run-asks.md` |
| `warehouse-v3.html` | Склад V3 целиком |
| `builder-v3.html` | Конструктор склада (`/api/v3/warehouses`). Склад можно создать из Excel и выгрузить в Excel: лист на каждую коллекцию спецификации, строка 1 — ключи полей, углы в градусах (`src/adaptive-v3/builder/specSheets.ts`, тест `tests/builder-xlsx.spec.ts`). Кнопка «Шаблон Excel» скачивает пустую книгу с листом README. Планировку можно взять из чертежа DXF (ASCII; DWG сначала сохранить как DXF): каждому слою назначается роль — контур здания, стеллажи, зона, ворота. Прямоугольники на слоях стеллажей становятся модулями, если размер совпал (±5 см) с типом стеллажа открытого склада; ярусы и ячейки по 2D-чертежу не узнать. Перед созданием страница показывает, что распознано и что пропущено (`src/adaptive-v3/builder/dxf.ts`, тест `tests/builder-dxf.spec.ts`, фикстуры рисует ezdxf: `tests/fixtures/builder/make-dxf-fixture.py`) |
| `scenario-v3.html`, `heavy-inbound-v3.html` | Сценарии склада, приёмка паллеты |
| `staff-v3.html`, `skills-v3.html` | Люди склада, навыки команды |
| `stand-v3.html`, `motion-v3.html`, `long-motion-v3.html`, `original-cart-v3.html`, `native-pair-v3.html` | Стенды моделей и анимаций |

Демо-сцены — визуальные фикстуры (`source_kind: visual_fixture`), а не результат расчёта; они так и подписаны.

Каждая страница объявляет источник данных в `<meta name="qoima-data-source">` (`demo`, `run`, `design`) и показывает бейдж: «Демо · не расчёт», «Расчёт» или «Проект склада · без расчёта» (`src/adaptive-v3/shell/sourceBadge.ts`). Смоук-тест проверяет бейдж на каждой странице.

## Запуск

Node 22.12+. Вместе с бэкендом — `./dev.ps1` из корня репозитория. Только фронт:

```powershell
npm ci
npm run dev
```

`http://127.0.0.1:5173/home-v3.html`; запросы `/api` проксируются на `http://127.0.0.1:8000`.

## Проверки

```powershell
npm run build
npm run test:smoke
```

Smoke использует установленный Google Chrome и сам поднимает production preview на 4173;
для уже запущенного сервера задайте `$env:QOIMA_TEST_BASE_URL`. Адверсариальные проверки V3 —
скрипты `npm run test:*:adversarial` и `test:warehouse:magnifier`.

Первая версия склада (V2, 72 × 48 м) удалена 2026-12-08; её код и модели остались в истории git
и в теге `archive/twin-v3-adaptive-2026-12-08`.
