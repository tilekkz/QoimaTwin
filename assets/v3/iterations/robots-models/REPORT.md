# QoimaTwin V3 — модели складских роботов

Все пять GLB получили `ROBOT_CHECK … PASS` при повторном импорте в пустую сцену Blender 5.0.1. Валидатор завершился с кодом 0. Размеры из спецификации относятся к демонстрационным моделям. [Результаты проверки](checks.json) · [Спецификация и референсы](../../specs/robots.dimensions.json) · [Валидатор](../../../../tools/blender/v3/check_robot_asset.py)

Для всех моделей измерены `min Y = 0` и центр пятна `X = Z = 0` в точности журнала проверки. В каждом GLB подтверждены конечная геометрия, единичный масштаб корня, цвет `#274CB6` и отсутствие вырожденных треугольников. Для каждого runtime-меша в GLB экспортирован один примитив с одним материалом. Число таких примитивов совпадает с числом мешей в валидаторе и приведено как бюджет draw calls для одного экземпляра.

Каждая модель проверена визуально в четырёх ракурсах 900 × 900. На листах поз каждый шарнир показан отдельным кадром. Для руки добавлен кадр захвата коробки, для зарядной станции — крупный план контактной площадки. Проверка поз охватывает показанные положения. Моделирование динамики, нагрузки и полный прогон по диапазонам суставов выходят за рамки этой приёмки. [Экспорт GLB](../../../../frontend/public/models/v3) · [Редактируемые исходники Blender и статистика](../../blender)

## robot-amr — тележка отбора

| Параметр | Spec | Измерено |
|---|---:|---:|
| Ширина X, м | 0,58 ± 3% | 0,58 |
| Высота Y, м | 1,45 ± 3% | 1,45 |
| Длина Z, м | 0,80 ± 3% | 0,80 |
| Детали в исходнике | ≥ 30 | 64 |
| Треугольники | ≤ 8 000 | 4 976 |
| Runtime-меши / draw calls | ≤ 10 | 9 |
| Материалы | ≤ 8 | 3 |

**Pivot.** `wheel_drive_left`, `wheel_drive_right` — X. `caster_swivel_front_left`, `caster_swivel_front_right`, `caster_swivel_rear_left`, `caster_swivel_rear_right` — Y. У каждого из них дочерняя ось качения X соответственно `caster_roll_front_left`, `caster_roll_front_right`, `caster_roll_rear_left`, `caster_roll_rear_right`.

**Якоря.** `lidar_front`, `lidar_rear`, `status_beacon`, `operator_screen`, `tote_slot_1`, `tote_slot_2`, `tote_slot_3`.

Три полки открыты для установки лотков. Видны кронштейны полок, экран, углубления для лидаров спереди и сзади, бампер и синяя полоса. Ролики имеют поворот и качение. Цапфы скрыты в упрощённых стаканах, чтобы сохранить один runtime-меш на ролик. Световая полоса и экран переданы цветом материала.

[Спереди](robot-amr/front.png) · [Сбоку](robot-amr/side.png) · [Сзади](robot-amr/rear.png) · [¾](robot-amr/three-quarter.png) · [Колёса и ролики, +45°](poses-robot-amr.png)

## robot-forklift — автономный штабелёр

| Параметр | Spec | Измерено |
|---|---:|---:|
| Ширина X, м | 1,00 ± 3% | 1,00 |
| Высота Y, м | 2,25 ± 3% | 2,25 |
| Длина Z с вилами, м | 2,50 ± 3% | 2,50 |
| Ход `fork_carriage` | Y, ≥ 1,00 м | Y, 1,07 м |
| Детали в исходнике | ≥ 45 | 105 |
| Треугольники | ≤ 16 000 | 6 188 |
| Runtime-меши / draw calls | ≤ 14 | 11 |
| Материалы | ≤ 8 | 5 |

**Pivot и slide.** `wheel_drive`, `wheel_load_left`, `wheel_load_right` — X. `fork_carriage` — поступательная группа по Y. Она несёт вилы, решётку, башмаки направляющих и якорь паллеты. Опорные ноги и грузовые ролики остаются на шасси.

**Якоря.** `lidar_front`, `lidar_rear`, `status_beacon`, `pallet_seat`, `safety_scanner_left`, `safety_scanner_right`.

Вилы опущены в bind-позе и проходят между неподвижными опорами. Нижняя поперечина смещена за канал движения башмаков. Цепи обозначены плоскими звеньями, цилиндр и шкивы остаются неподвижными при подъёме. Это упрощает привод и сохраняет видимую независимость каретки от опорных ног.

[Спереди](robot-forklift/front.png) · [Сбоку](robot-forklift/side.png) · [Сзади](robot-forklift/rear.png) · [¾](robot-forklift/three-quarter.png) · [Колёса +45° и полный подъём](poses-robot-forklift.png)

## robot-arm — манипулятор с вакуумным захватом

| Параметр | Spec | Измерено |
|---|---:|---:|
| Диаметр `arm_base_housing`, м | 0,20 ± 5% | 0,20 |
| Вылет до `tool_flange`, м | 1,30 ± 3% | 1,30 |
| Высота `base_mount`, м | 0,60 | 0,60 |
| Детали в исходнике | ≥ 30 | 51 |
| Треугольники | ≤ 12 000 | 6 356 |
| Runtime-меши / draw calls | ≤ 14 | 14 |
| Материалы | ≤ 8 | 3 |

**Цепь pivot.** `j1_base` (Y) → `j2_shoulder` (X) → `j3_elbow` (X) → `j4_wrist_1` (X) → `j5_wrist_2` (Y) → `j6_wrist_3` (Z). В bind-позе плечо и фланец на одной высоте вдоль +Z. Постамент смещён внутри общего пятна, чтобы центр пятна пришёлся на начало координат.

**Якоря.** `base_mount` — верх постамента. `tool_flange` — торец фланца. `tool_tcp` — центр плоскости присосок.

Суставы сведены к цилиндрическим корпусам и кольцам, звенья — к трубам с концевыми муфтами. Четыре присоски имеют фиксированную форму. Коробка и конвейер существуют только в кадре проверки позы.

[Спереди](robot-arm/front.png) · [Сбоку](robot-arm/side.png) · [Сзади](robot-arm/rear.png) · [¾](robot-arm/three-quarter.png) · [Шесть осей и захват коробки](poses-robot-arm.png)

## robot-drone — складской квадрокоптер

| Параметр | Spec | Измерено |
|---|---:|---:|
| Размах с защитой, м | 0,76 ± 3% | 0,76 |
| Высота, м | ≤ 0,35 | 0,2795 |
| Детали в исходнике | ≥ 25 | 62 |
| Треугольники | ≤ 6 000 | 5 912 |
| Runtime-меши / draw calls | ≤ 8 | 8 |
| Материалы | ≤ 7 | 4 |

**Pivot.** `prop_1`, `prop_2`, `prop_3`, `prop_4` — Y. Статоры и защитные кольца неподвижны.

**Якоря.** `camera_front`, `lidar_top`, `status_beacon`, `dock_contact`.

Четыре открытых кольца имеют реальные просветы вокруг винтов. Число сегментов колец уменьшено ради бюджета треугольников. Дрон опирается на оба полоза. Камера выполнена в виде статичного гимбала, а винты — в виде жёстких двухлопастных узлов.

[Спереди](robot-drone/front.png) · [Сбоку](robot-drone/side.png) · [Сзади](robot-drone/rear.png) · [¾](robot-drone/three-quarter.png) · [Четыре винта, ±30°](poses-robot-drone.png)

## robot-charger — настенная напольная станция

| Параметр | Spec | Измерено |
|---|---:|---:|
| Ширина X, м | 0,49 ± 3% | 0,49 |
| Высота Y, м | 0,29 ± 3% | 0,29 |
| Длина Z, м | 0,62 ± 3% | 0,62 |
| Детали в исходнике | ≥ 10 | 20 |
| Треугольники | ≤ 2 500 | 880 |
| Runtime-меши / draw calls | ≤ 4 | 4 |
| Материалы | ≤ 5 | 4 |

**Pivot и slide.** Станция полностью статична.

**Якоря.** `dock_contact` — центр общей плоскости двух контактов. `status_beacon` — передняя синяя индикация.

У корпуса плоская тыльная сторона, просветы между вентиляционными ламелями и передняя площадка с двумя контактами на изоляторе. Глубина вентиляции ограничена условной задней стенкой, электроника представлена корпусом.

[Спереди](robot-charger/front.png) · [Сбоку](robot-charger/side.png) · [Сзади](robot-charger/rear.png) · [¾](robot-charger/three-quarter.png) · [Контакты крупным планом](poses-robot-charger.png)

## Контроль исходной спецификации

| Файл | SHA-256 до и после |
|---|---|
| `assets/v3/specs/robots.dimensions.json` | `6d589d42d70b687d017c17564d88ed202bed5865df32047f5dbbe7d4073ab300` |
| `tools/blender/v3/check_robot_asset.py` | `ab3f6332347e6dad1f316d7da22e5dde487ce61997be24e27b0d06c2c4d41204` |

## Acceptance and integration (2026-12-08)

- Spec and checker hashes unchanged: `robots.dimensions.json` 6d589d42…ab300, `check_robot_asset.py` ab3f6332…41204.
- Checker re-run independently in Blender 5.0.1: all five assets PASS, exit 0.
- Renders and pose sheets reviewed. No heavy fixes needed.
- `frontend/src/adaptive-v3/twin/twinRobotsScene.ts` now loads the five GLBs. Each file is pinned by its sha256 and refused if it differs. The models are drawn instanced, one batch per joint.
- **Wheels** turn by distance driven (summed position deltas ÷ axle height).
- **Forks** lift 0.12 m when loaded.
- **Arm:**
  - base yaw plus planar two-link IK, using link lengths taken from the asset;
  - the tool points down;
  - unreachable targets are pulled in, and the parcel follows the real tool tip.
- **Propellers** spin unless the drone is charging.
- **Charger** stands beside the docked robot, towards the nearer side wall, 0.85 m out (forklift half width + charger half depth + gap).
- If loading fails, the earlier box placeholders stay.
- `check-twin-robots-v3.mjs` passes with the models, and the staged screenshots in `assets/v3/iterations/twin/robots-stage1/` were regenerated.
