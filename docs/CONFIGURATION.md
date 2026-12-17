# Konfiguracja

## Kolejnosc zrodel

Aplikacja waliduje ustawienia przed uruchomieniem. Priorytet jest nastepujacy: zmienne srodowiskowe kontenera, plik JSON wskazany przez `CONFIG_FILE`, wartosci domyslne modelu. W managed Portal montuje plik tylko do odczytu i wstrzykuje krotkotrwale poswiadczenie powiadomien. W standalone `CONFIG_FILE` jest domyslnie pusty i konfiguracja pochodzi z `.env`; rekordy kamer sa osobnymi danymi domenowymi w wolumenie.

Nieprawidlowa wartosc, brak wymaganego JWT w managed albo niedostepny wymagany sekret powoduje odmowe gotowosci/startu. Sekrety i RTSP URL sa redagowane w logach.

## Ustawienia uruchomieniowe

| Nazwa | Domyslna | Restart | Poufne | Znaczenie |
| --- | --- | --- | --- | --- |
| `PLATFORM_MODE` | `standalone` | tak | nie | `standalone` albo `managed` |
| `BASE_PATH` | `/` | tak | nie | sciezka UI, zawsze zaczyna i konczy sie `/` |
| `DATA_DIR` | `/data` | tak | nie | dedykowany wolumen danych |
| `CONFIG_FILE` | puste | tak | wrazliwe | opcjonalny JSON; w managed `/run/portal-config/config.json` |
| `BOOTSTRAP_BACKUP_FILE` | puste | tak | wrazliwe | wewnetrzna sciezka jednorazowego importu przy pustym store |
| `BOOTSTRAP_BACKUP_FILE_HOST` | `.empty.backup` | tak | wrazliwe | hostowa sciezka backupu montowanego jako sekret tylko w standalone |
| `MASTER_KEY_FILE` | puste | tak | wrazliwe | w managed pusty tworzy `/data/master.key` (0600); standalone nadpisuje sciezka sekretu |
| `MEDIAMTX_API_URL` | `http://mediamtx:9997` | tak | nie | prywatne API MediaMTX |
| `MEDIAMTX_HLS_URL` | `http://mediamtx:8888` | tak | nie | prywatne zrodlo proxy HLS |
| `MEDIA_REQUEST_TIMEOUT_SECONDS` | `12` | nie | nie | timeout 1–60 s polaczen z MediaMTX |
| `STATUS_REFRESH_SECONDS` | `15` | nie | nie | sprawdzanie statusu co 5–300 s |
| `JWT_ISSUER` | puste | tak | wrazliwe | wymagany issuer w managed |
| `JWT_AUDIENCE` | `imou-camera-viewer` | tak | nie | audience rowne identyfikatorowi uslugi |
| `JWT_JWKS_URL` | puste | tak | wrazliwe | wewnetrzny JWKS `control-api`, wymagany w managed |
| `PLATFORM_ORIGIN` | puste | tak | wrazliwe | zgodny wstecz origin Portalu do `postMessage`; w managed nadpisywany przez `PLATFORM_PORTAL_ORIGIN` |
| `PLATFORM_PORTAL_ORIGIN` | wstrzykuje Portal | nie | wrazliwe | origin Portalu renderowany przez docker-agent z `PORTAL_PUBLIC_URL`; nie ustawiaj go w paczce |
| `PLATFORM_INTEGRATION_MODE` | wstrzykuje Portal | nie | nie | `isolated` wymaga dokladnego originu; `trusted-lan`/`disabled` oznacza wspolny origin i adapter uzywa `window.location.origin` |
| `PLATFORM_NOTIFICATIONS_URL` | puste | nie | wrazliwe | wewnetrzny endpoint powiadomien `control-api` w managed |
| `SERVICE_TOKEN_FILE` | `/run/portal-secrets/notification_credential` | tak | wrazliwe | krotkotrwale poswiadczenie montowane przez Portal |
| `SETTINGS_ACCESS_KEY_FILE` | `/run/secrets/settings_access_key` | tak | wrazliwe | lokalna ochrona modyfikacji w standalone |
| `ALLOW_PUBLIC_CAMERA_HOSTS` | `false` | nie | nie | jawny opt-in dla adresow spoza allowlisty |
| `CAMERA_ALLOWED_NETWORKS` | prywatne CIDR IPv4/IPv6 | nie | wrazliwe | lista CIDR rozdzielona przecinkami |
| `RTSP_RELAY_HOST` | puste | tak | nie | opcjonalny host pomocnika RTSP, np. `host.docker.internal` |
| `RTSP_RELAY_PORT` | `18554` | tak | nie | port pomocnika uzywany tylko z ustawionym hostem |

Panel Portalu pokazuje ustawienia timeoutu MediaMTX, interwalu statusu, opt-in dla publicznych hostow, allowliste CIDR oraz opcjonalny host/port mostu RTSP. Metadane formularza (`x-secret`, `x-sensitive`, `x-restart-required`, `x-group`, `x-order`, `x-help`, `x-placeholder`) sa w `platform/config.schema.json`. Tozsamosc Portalu, sciezki runtime i lokalizacje poswiadczen sa stalymi wdrozeniowymi Compose, a nie polami edytowalnymi przez uzytkownika.

## Sekrety standalone

`make bootstrap` tworzy losowe pliki w ignorowanym `.secrets/`. Katalog ma prawa 0700, a pliki 0444: taki odczyt jest konieczny, aby nieuprzywilejowany UID 10001 mogl odczytac pliki sekretow montowane przez Docker Compose jako bind mount. Katalog pozostaje dostepny tylko dla wlasciciela hosta. Nie przenos wartosci do `.env`, nie wyswietlaj ich w CI i nie zmieniaj klucza master bez migracji/re-encryption danych.

W managed Portal nie pozwala paczce deklarowac wlasnych `configs` ani `secrets` Compose. Aplikacja tworzy `/data/master.key` atomowo z prawami 0600 w tym samym trwalym wolumenie co zaszyfrowany store. Portal sam montuje tylko swoje krotkotrwale poswiadczenie powiadomien pod `/run/portal-secrets/notification_credential`.

Podglad kamer nie wymaga logowania. Klucz ustawien jest wymagany tylko przy mutacjach CRUD/import w standalone; w managed wymagane sa JWT i `imou-camera-viewer.manage`.

## Konfiguracja kamer

Kamera nie jest globalnym ustawieniem platformowym. Jej rekord zawiera nazwe, lokalizacje, host, port RTSP, kanal, profil glowny/pomocniczy, transport, uzytkownika, haslo i stan aktywacji. Haslo mozna pozostawic puste podczas edycji, aby zachowac poprzednie. Odpowiedzi API zwracaja jedynie `passwordConfigured`, nigdy haslo ani kompletny RTSP URL.

Domyslna allowlista obejmuje `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` i `fc00::/7`. Nazwa DNS jest akceptowana dopiero po rozwiazaniu wszystkich adresow do dozwolonych sieci. `ALLOW_PUBLIC_CAMERA_HOSTS=true` znosi te ochrone i powinno byc uzywane tylko po ocenie SSRF/firewalla.

`RTSP_RELAY_HOST` nie zmienia ani nie ujawnia hosta zapisanego w rekordzie kamery. Backend nadal waliduje rzeczywisty adres NVR przed skonfigurowaniem MediaMTX, a dopiero punkt polaczenia TCP kieruje do zaufanego pomocnika hosta. Login i haslo pozostaja w zaszyfrowanym store oraz w prywatnej konfiguracji MediaMTX; pomocnik przekazuje nieinterpretowany strumien TCP i ich nie odczytuje.

## Zmiana konfiguracji

W standalone zmien `.env` i uruchom ponownie `docker compose up -d`. W managed zmien ustawienie przez dolna pozycje „Ustawienia” glownego Portalu; Portal montuje nowy plik i restartuje usluge zgodnie z `reloadStrategy: restart`. Aplikacja nie utrzymuje kopii platformowego panelu globalnych ustawien.
