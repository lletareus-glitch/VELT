# Архитектура защиты коммерческого продукта VELT

Документ описывает **Шаг 1 (фундамент для MVP)** и целевую архитектуру четырёх контуров защиты **VELT** (Electron + TypeScript + Vite + ESP32-C3 + FastAPI / Supabase).

> **Главный инженерный принцип:** абсолютный **0 overhead** в горячем пути рисования (`src/engine/`, 60+ FPS на `1920×1080+`) и в потоке телеметрии контроллера (`bridge/`). Криптография и проверка лицензии выполняются **строго один раз** на старте приложения, аутентификация ESP32-C3 — **строго один раз** при подключении (handshake), а проверка целостности — асинхронно в фоне.

---

## 1. Структура интеграции и границы доверия

```text
VELT/
├── src/                                  # [UNTRUSTED] Renderer (Canvas 60 FPS, UI)
│   ├── desktop/bridge.ts                 # Типизированный IPC-контракт (только Public* DTO)
│   ├── engine/                           # Ноль криптографии, ноль IPC в цикле rAF
│   ├── input/                            # PointerInputProvider + ControllerInputProvider
│   └── ui/                               # HUD и Настройки
├── electron/                             # [TRUSTED] Main process + изолированный guard
│   ├── main.cjs                          # 1x проверка на старте + санитизированный IPC
│   ├── preload.cjs                       # contextBridge (sandbox: true, contextIsolation: true)
│   └── velt_guard/                       # Исходники TS (НЕ попадают в release app.asar!)
│       ├── types.ts                      # Контракты license.velt, HWID, handshake, N-API ABI
│       ├── interfaces.ts                 # IHwidProvider, ILicenseProvider, IDeviceAuthenticator
│       ├── index.ts                      # Фабрика: native .node -> fallback MVP TS stubs
│       ├── native/
│       │   └── NativeGuardAdapter.ts     # Адаптер под будущий C++ N-API аддон velt_guard.node
│       └── stubs/
│           ├── MvpHwidProvider.ts        # Взвешенный HWID + fuzzy-матчинг (MVP)
│           ├── MvpLicenseProvider.ts     # Парсер + Ed25519 верификатор license.velt (MVP)
│           ├── MvpDeviceAuthenticator.ts # Challenge-response HMAC-SHA256 + anti-replay
│           ├── MvpIntegrityProvider.ts   # Хук целостности файлов и подписи обновлений
│           └── MvpResourceCryptoProvider.ts # Хук AES-256-GCM дешифрации ассетов
├── dist-electron/                        # [BUILD] Скомпилированный CJS без source maps
│   └── velt_guard.cjs                    # Готов к bytenode (.jsc) / обфускации / замене на .node
├── native/velt_guard/                    # [PHASE 2] Будущий C++ N-API аддон (CMake + VMProtect)
├── bridge/                               # Локальный мост WebSocket / USB-Serial
│   ├── auth-protocol.mjs                 # Фрейминг handshake (auth_hello / challenge / response)
│   ├── ws-hub.mjs                        # 1x handshake -> raw zero-parse fast path relay
│   ├── serial_to_ws.py                   # USB-Serial -> WebSocket мост
│   └── test_ws_sender.py                 # Генератор тестовой телеметрии
├── scripts/
│   ├── build-guard.mjs                   # Сборка velt_guard.cjs без .map и комментариев
│   └── dev-electron.mjs                  # Автосборка guard + Vite + Electron
├── docs/
│   ├── SECURITY_ARCHITECTURE.md          # Этот документ
│   └── backend_schema.sql                # SQL-схема PostgreSQL (Supabase) с RLS
└── tsconfig.electron.json                # Строгий TS-чек для electron/velt_guard
```

### Потоки данных и разделение ответственности

```mermaid
flowchart LR
  ESP["ESP32-C3<br/>(device_secret в flash)"] -->|"1x handshake (HMAC-SHA256)<br/>затем чистый поток 60-120Hz"| BR["bridge / ws-hub<br/>(fast path после AUTH_OK)"]
  BR -->|"1x verifyResponse"| VG["velt_guard<br/>(MVP TS -> C++ .node + VMP)"]
  BR -->|"raw JSON (0 crypto)"| REN["src/ Renderer<br/>(Canvas 60 FPS)"]
  MAIN["electron/main.cjs"] -->|"1x на старте:<br/>HWID + license.velt"| VG
  MAIN -->|"PublicSecurityState DTO<br/>(без секретов)"| PRE["preload.cjs<br/>(contextBridge)"]
  PRE --> REN
  API["FastAPI + Supabase<br/>(Ed25519 private key в env/KMS)"] -.->|"только активация / перенос<br/>/ выдача license.velt"| MAIN
```

| Слой | Уровень доверия | Ответственность | Что строго запрещено |
| --- | --- | --- | --- |
| `src/` (Renderer) | Низкий | Рендер Canvas, UI, ввод, кэш списка `modules` | Хранить ключи, читать `license.velt`, проверять HMAC, звать IPC в `rAF` |
| `electron/preload.cjs` | Мост | Проброс строгого `window.veltDesktop.security` | Пробрасывать `ipcRenderer`, `fs`, сырой `guard` или оракулы проверки |
| `electron/main.cjs` | Высокий | 1× запуск `guard`, хранение `license.velt`, валидация IPC | Не проверять лицензию каждый кадр; не отдавать `secretEnc` и сырые серийники ПК |
| `velt_guard` | Максимальный | HWID, Ed25519, HMAC-SHA256, AES-256-GCM, целостность | Содержать UI-логику или сетевые вызовы; отдавать наружу открытые секреты |
| `bridge/` | Средний | 1× `auth_hello` → `auth_ok`, затем сырой relay без `JSON.parse` | Пересылать `auth_*` в renderer; хранить мастер-ключ |
| Backend (FastAPI) | Серверный | Выпуск/подпись `license.velt`, учёт переносов, реестр ESP32-C3 | Светить приватный Ed25519 ключ в БД, логах или клиентских сборках |

---

## 2. Формат файла лицензии `license.velt`

Файл хранится локально по пути `%APPDATA%\velt\license.velt` (UTF-8 JSON-конверт).

### Внешний конверт (`LicenseFileV1`)

```json
{
  "format": "velt-license",
  "v": 1,
  "alg": "Ed25519",
  "kid": "velt-ed25519-2026-01",
  "payloadB64": "eyJ2IjoxLCJsaWNlbnNlSWQiOiIuLi4ifQ",
  "sigB64": "8kQ2...64_bytes_base64url..."
}
```

### Правило подписи (Domain Separation + Canonicalization)
Чтобы исключить повторное использование подписи между протоколами (например, подсунуть манифест обновления вместо лицензии), Ed25519 подписывает **строго**:

```text
message = UTF8("VELT-LICENSE-V1\n") || UTF8(payloadB64)
sigB64  = base64url(Ed25519.Sign(privateKey[kid], message))
```

`payloadB64` формируется сервером из канонического JSON (RFC 8785 / отсортированные ключи, без лишних пробелов) и декодируется клиентом **только из этой же строки** после (или до, но без доверия до) проверки `Ed25519.Verify`. Поле `kid` внутри `payload` обязано совпадать с `envelope.kid`.

### Декодированный `payload` (`LicensePayloadV1`)

```json
{
  "v": 1,
  "licenseId": "3f9a1c0b-7e12-4c8d-9a44-5b1f0e2c9101",
  "kid": "velt-ed25519-2026-01",
  "customerName": "Гимназия №12",
  "plan": "school_single",
  "modules": ["core", "pro_brushes", "custom_stamps"],
  "maxControllers": 2,
  "issuedAt": "2026-12-17T08:00:00Z",
  "expiresAt": null,
  "graceUntil": null,
  "hwid": {
    "version": 1,
    "compositeHash": "a91f...64_hex...",
    "factors": {
      "motherboard": "11ab...64_hex...",
      "cpu": "22cd...64_hex...",
      "machine_guid": "33ef...64_hex...",
      "disk": "4401...64_hex...",
      "mac": "5502...64_hex..."
    },
    "minMatchScore": 0.65
  },
  "devices": [
    {
      "serial": "VLT-C3-2026-000142",
      "alg": "hmac-sha256-v1",
      "secretEnc": "<base64url(nonce12.ciphertext.tag16)>"
    }
  ],
  "transferSeq": 0,
  "watermarkId": "WM-0042-9F1C"
}
```

### Устойчивый HWID (допуск на частичный апгрейд ПК)
Сырые серийники железа никогда не покидают ПК и не попадают в лицензию — используются солёные SHA-256 хеши `SHA256("VELT-HWID-V1::" + key + ":" + normalized)`.

| Фактор | Источник (C++ N-API в проде) | Вес |
| --- | --- | --- |
| `motherboard` | SMBIOS System UUID (`GetSystemFirmwareTable`) | `0.30` |
| `cpu` | CPUID brand string + stepping + cores | `0.25` |
| `machine_guid` | Windows `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid` | `0.20` |
| `disk` | Серийник системного NVMe/SATA (`DeviceIoControl`) | `0.15` |
| `mac` | Первый физический (не виртуальный) MAC-адрес | `0.10` |

- Порог по умолчанию `minMatchScore = 0.65`: замена диска (`-0.15`), сетевой карты (`-0.10`) или переустановка ОС (`-0.20`) оставляет `score >= 0.75` — лицензия продолжает работать.
- Перенос на другой ПК даёт `score <= 0.25` (даже при одинаковой модели CPU) → статус `hwid_mismatch` → перенос через сервер (`transferSeq++`, выпуск нового `license.velt`).
- **Защита от отката часов (офлайн):** сохраняется монотонный маркер `lastSeenClockMs` (допуск сдвига ±10 мин). В [main.cjs](file:///d:/Project/VELT/electron/main.cjs) сброс настроек **не** сбрасывает `lastSeenClockMs`. В C++ фазе маркер дублируется в защищённое хранилище (DPAPI/реестр).

---

## 3. Протокол рукопожатия (`bridge` ↔ ESP32-C3)

### Машина состояний

```mermaid
sequenceDiagram
  participant ESP as ESP32-C3
  participant BR as bridge/ws-hub
  participant VG as velt_guard (IDeviceAuthenticator)

  ESP->>BR: {"type":"auth_hello","v":1,"device_serial":"VLT-C3-2026-000142","fw":"0.1.0"}
  BR->>VG: createChallenge(device_serial)
  VG-->>BR: challenge_id + 32B CSPRNG nonce (TTL 5s)
  BR->>ESP: {"type":"auth_challenge","v":1,"challenge_id":"...","nonce":"<64-hex>","alg":"hmac-sha256-v1","ttl_ms":5000}
  Note over ESP: HW HMAC-SHA256:<br/>HMAC(secret, "VELT-AUTH-V1\n"+serial+"\n"+nonce+"\n"+fw)
  ESP->>BR: {"type":"auth_response","v":1,"challenge_id":"...","device_serial":"...","fw":"0.1.0","hmac":"<64-hex>"}
  BR->>VG: verifyResponse(...) + burn nonce + timingSafeEqual
  VG-->>BR: {ok: true, session_id}
  BR->>ESP: {"type":"auth_ok","v":1,"session_id":"...","status":"authenticated"}
  Note over ESP,BR: Сокет переведён в streamingFastPath.<br/>Дальше 0 криптографии и 0 JSON.parse на пакет!
  ESP->>BR: {"yaw":12.4,"pitch":-3.1,"spray":true,"intensity":0.85}
```

### Ошибки и защита от атак
- **Replay-атака:** каждый `nonce` (256 бит CSPRNG) **одноразовый** и удаляется из `pending` немедленно при первой проверке (даже неуспешной). TTL — `5000 мс`.
- **Timing-атака:** сравнение 32-байтного HMAC выполняется через `crypto.timingSafeEqual` (в C++ — `CRYPTO_memcmp` / `sodium_memcmp`).
- **DoS / brute-force:** размер таблицы `pending` ограничен (`128`), после `3` неудачных попыток сокет закрывается с кодом `4003`.
- **Как верифицировать `device_secret` офлайн (ключевое архитектурное решение):**
  - **НЕ кладите** один глобальный `MASTER_KEY` в открытый JS.
  - **Фаза 1–2 (HMAC-SHA256):** для каждого контроллера генерируется случайный 32-байтный `device_secret` (прошивается в NVS ESP32-C3, в БД хранится в AES-256-GCM конверте). При выпуске `license.velt` для конкретного клиента сервер кладёт в `devices[].secretEnc` секреты **только его** баллончиков, зашифрованные AES-256-GCM под ключ клиентской сборки/guard. Распаковка происходит строго внутри C++ `velt_guard.node` (VMProtect), поэтому открытый `device_secret` никогда не попадает в кучу V8, а компрометация одного клиента не раскрывает баллончики других клиентов.
  - **Фаза 3 (опционально, v2):** поле `alg` уже поддерживает `ecdsa-p256-v2` — при переходе на асимметричную схему приватный ключ вообще никогда не покидает ESP32-C3, а в `license.velt` лежит только публичный ключ.

### Аппаратная защита ESP32-C3 (переход на ESP-IDF)
На этапе MVP (Arduino IDE) отлаживайте прошивку с открытым флэшем, используя `mbedtls_md_hmac` (в ESP32-C3 использует аппаратный SHA-ускоритель) или `esp_hmac_calculate` (если ключ помещён в eFuse `KEY_PURPOSE_HMAC_UP`).

Перед серийным выпуском (в **ESP-IDF**):
1. Хранить `device_secret` в **NVS-разделе с NVS Encryption** (или eFuse HMAC key block — тогда ключ физически нечитаем даже при компрометации RAM).
2. Включить **Secure Boot v2** (RSA-3072 или ECDSA-P256; приватный ключ подписи прошивки хранить офлайн).
3. Включить **Flash Encryption в режиме Release** (НЕ `Development` на клиентских устройствах!).
4. Отключить `DIS_USB_JTAG`, `DIS_PAD_JTAG`, `DIS_DOWNLOAD_MANUAL_ENCRYPT` и перевести UART ROM Download в `SECURE_DOWNLOAD_ENABLE` (только на финальной партии, после полного теста — eFuse прожигаются **однократно и необратимо**).
5. Передавать `fw` версию в `auth_hello` и `auth_response` — сервер/приложение сможет предупреждать о старой прошивке.

---

## 4. Серверная часть (FastAPI + Supabase PostgreSQL + Render)

Полный SQL-скрипт с типами, индексами, триггерами `updated_at` и `ENABLE ROW LEVEL SECURITY` находится в [backend_schema.sql](file:///d:/Project/VELT/docs/backend_schema.sql).

### Таблицы БД
- `customers` — клиенты (школы, студии, партнёры).
- `modules` — справочник платных модулей (`core`, `pro_brushes`, `custom_stamps`, `text_fx`, `multi_controller`, `kiosk_branding`, `classroom_sync`).
- `licenses` — лицензии (`license_key_hash`, `license_key_prefix`, `plan`, `status`, `max_controllers`, `max_transfers`, `transfer_seq`, `hwid_*`, `signing_kid`, `watermark_id`, `expires_at`).
- `license_modules` — связь многие-ко-многим лицензий и активных модулей.
- `devices` — реестр ESP32-C3 (`device_serial`, `auth_alg`, `secret_ciphertext`, `secret_nonce`, `secret_tag`, `kek_version`, `public_key_pem`, `customer_id`, `license_id`, `status`).
- `activation_logs` — append-only журнал аудита всех активаций, выдач, переносов, отзывов и привязок контроллеров.
- `app_releases` — подписанные Ed25519 релизы для безопасной проверки обновлений.

### Хранение ключей (Render / Supabase)
- `VELT_ED25519_PRIVATE_KEY_<KID>` — приватный ключ подписи `license.velt` (строго в encrypted env / KMS, **никогда** в БД и не в Git).
- `VELT_UPDATE_ED25519_PRIVATE_KEY` — отдельный ключ подписи манифестов обновлений.
- `VELT_DEVICE_KEK_V1` — 32-байтный ключ шифрования `device_secret` в таблице `devices` (envelope encryption AES-256-GCM).
- `SUPABASE_SERVICE_ROLE_KEY` — используется только FastAPI-сервером; на всех таблицах включён RLS без политик для `anon`/`authenticated`.

### REST API (FastAPI, префикс `/api/v1`)

#### Клиентские эндпоинты (rate-limited, без админ-токена)
| Метод | Путь | Назначение |
| --- | --- | --- |
| `POST` | `/licenses/activate` | Первичная привязка `license_key` к `hwid` (`requestPayload` из приложения) → возвращает подписанный `license.velt` |
| `POST` | `/licenses/offline-issue` | Офлайн-выдача `license.velt` по `license_key` + `requestPayload` (через портал/менеджера для ПК без интернета) |
| `POST` | `/licenses/transfer` | Перенос лицензии на новый HWID (проверка `transfer_seq < max_transfers`, `transfer_seq++`, новый `license.velt`) |
| `POST` | `/licenses/refresh` | Повторное скачивание актуального `license.velt` (после докупки модуля или привязки нового баллончика) |
| `GET` | `/licenses/status` | Опциональная онлайн-проверка статуса отзыва (по `license_id` + `transfer_seq`, если появился интернет) |
| `GET` | `/updates/latest` | Получение последнего опубликованного релиза (`?channel=stable&platform=win32-x64`) + `manifest_sig_b64` |

#### Админские эндпоинты (JWT / RBAC, только для админ-панели / производства)
| Метод | Путь | Назначение |
| --- | --- | --- |
| `POST/GET/PATCH` | `/admin/customers` | Управление клиентами |
| `POST/GET/PATCH` | `/admin/licenses` | Выпуск новой лицензии (ключ возвращается 1 раз), продление, управление `modules` |
| `POST` | `/admin/licenses/{id}/reset-hwid` | Ручной сброс привязки HWID (поддержка) |
| `POST` | `/admin/licenses/{id}/revoke` | Отзыв лицензии с записью причины в `activation_logs` |
| `POST` | `/admin/devices/provision` | Заводская регистрация ESP32-C3: генерация `device_secret`, шифрование KEK, одноразовая выдача секрета прошивальщику |
| `POST` | `/admin/devices/{serial}/pair` | Привязка/отвязка баллончика к `customer_id` / `license_id` |
| `POST` | `/admin/releases` | Публикация релиза и автоматическая подпись манифеста Ed25519 |
| `GET` | `/admin/logs` | Просмотр журнала `activation_logs` с фильтрацией |

---

## 5. План переноса `velt_guard` в C++ N-API + VMProtect

### Какие функции виртуализировать в VMProtect

> **Антипаттерн:** не виртуализируйте весь `.node` файл и не возвращайте из нативной функции примитивный `bool isLicensed()` — его легко пропатчить в один байт (`mov al, 1; ret`). Возвращайте структурированный результат с полями `modules`, `watermarkId`, `licenseId`, `maxControllers` и (в проде) проверяйте подпись/целостность результата внутри самой функции.

| Функция / класс | Перенос в C++ | Режим VMProtect | Причина |
| --- | --- | --- | --- |
| `ILicenseProvider.verifyBytes` | Да | **ULTRA** (Virt + Mut) | Главная цель патчинга: проверка Ed25519, дат, `kid`, HWID и сборка DTO |
| Встроенный Ed25519 public keyring | Да | **ULTRA** (split/XOR) | Нельзя позволить простую замену публичного ключа в `.rdata` hex-редактором |
| `IDeviceAuthenticator.verifyResponse` | Да | **ULTRA** | Распаковка `secretEnc`, HMAC-SHA256, `timingSafeEqual`, сжигание nonce |
| `IDeviceAuthenticator.loadDeviceBindings` | Да | **VIRTUALIZATION** | Хранит расшифрованные секреты в нативной памяти (обнуление через `SecureZeroMemory` в `dispose`) |
| `IResourceCryptoProvider.decryptResource` | Да | **ULTRA** | Содержит ключи AES-256-GCM для платных ассетов |
| `IIntegrityProvider.verifyUpdate` | Да | **ULTRA** | Предотвращает подмену автообновления |
| `IHwidProvider.getSnapshot` | Да | **VIRTUALIZATION** | Скрывает прямые вызовы SMBIOS/CPUID/NVMe и доменную соль `HWID_DOMAIN_SALT` |
| `IHwidProvider.match` | Да | **VIRTUALIZATION** | Веса факторов и порог `minMatchScore` |
| `IIntegrityProvider.verifyAppIntegrity` | Да | **VIRTUALIZATION** | Проверка подписанного манифеста файлов `app.asar` / `.node` |
| `IDeviceAuthenticator.createChallenge` | Да | **MUTATION** | Быстрая генерация CSPRNG nonce (`BCryptGenRandom` / `RAND_bytes`) |
| `ILicenseProvider.hasModule` | Опционально | **MUTATION** | Лёгкая проверка кэша; критичнее связывать с загрузкой самого модуля |
| `NativeGuardAdapter.ts` / IPC glue | Нет (JS) | `NONE` | Защищать `bytenode` + обфускацией; не хранит секретов |
| `src/engine/*` и `bridge` fast path | **Нет** | `NONE` | Критично для 60 FPS; виртуализация здесь бессмысленна и вредна |

### Подготовка Electron-сборки (EXE / ASAR)
1. **Уже сделано в MVP:**
   - `build:guard` собирает `electron/velt_guard/index.ts` → `dist-electron/velt_guard.cjs` с `sourcemap: false`, `minify: true`, `legalComments: 'none'`.
   - В `package.json` (`build.files`) исключены исходники `electron/velt_guard/**/*` и `**/*.map`.
   - `devTools` отключены в релизных сборках (`DEV_URL` отсутствует).
   - `electron-builder` уже обновляет ASAR integrity resource в `VELT.exe` (включите Electron Fuse `EnableEmbeddedAsarIntegrityValidation` и `OnlyLoadAppFromAsar` на шаге 2!).
2. **Шаг 2 (hardening перед коммерческими продажами):**
   - Подключить `bytenode` для `dist-electron/velt_guard.cjs` и `electron/main.cjs` (`.jsc` байткод под точную версию Electron) + лёгкую обфускацию (без тяжёлых control-flow циклов в `src/`).
   - Генерировать подписанный Ed25519 `integrity.manifest.json` для `app.asar`, `velt_guard.node` и `bridge/`.
   - Вшивать индивидуальный `VELT_BUILD_WATERMARK` на этапе CI-сборки (и в `.node`, и в метаданные лицензии).
   - Подписывать `VELT.exe`, `VELT Setup 1.0.0.exe` и `velt_guard.node` сертификатом **Windows Authenticode** (желательно EV / Trusted Signing) с RFC 3161 timestamp, чтобы избежать предупреждений SmartScreen на школьных ПК.
