# Imou Camera Viewer

Imou Camera Viewer 0.4.0 wyswietla podglad wszystkich kanalow rejestratora jako jedna bezszwowa, responsywna sciane wideo. Widok nie wymaga logowania w trybie standalone; dane dostepowe sa zapisywane raz w ustawieniach, szyfrowane w wolumenie serwera i nigdy nie sa wysylane do przegladarki. Aplikacja dziala w Safari na macOS i iPhone oraz we wspolczesnych przegladarkach obslugujacych HLS/MSE.

## Szybki start

Wymagane sa Docker z Compose v2, okolo 1 GiB RAM oraz lacznosc hosta z siecia kamer. Lokalne testy frontendu wymagaja Node 22 i pnpm 10; samo uruchomienie ich nie wymaga, bo build odbywa sie w Dockerze.

```sh
cp .env.example .env
make bootstrap
make up
```

Otworz `http://localhost:8080/` na Macu albo `http://ADRES_IP_MACA:8080/` na iPhonie w tej samej, zaufanej sieci. `APP_BIND_ADDRESS=0.0.0.0` umozliwia dostep z LAN; ustaw `127.0.0.1`, jezeli podglad ma byc tylko lokalny. Do wystawienia poza LAN uzyj terminacji TLS i kontroli dostepu — nie publikuj bezposrednio RTSP ani portow MediaMTX.

```sh
make test
make platform-package
```

Przy pierwszym uruchomieniu testow poza Dockerem wykonaj `make dev-install`; wymaga to Python 3.13, Node 22 z Corepack i dostepu do rejestrow zaleznosci.

Paczka powstaje jako `dist/imou-camera-viewer-0.4.0.mspkg`.

## Pierwsze kamery

W UI wybierz „Ustawienia”, dodaj rejestrator i podaj lokalny host, port RTSP, dane dostepowe oraz liczbe kanalow. Dla Dahua/Imou aplikacja tworzy kanaly wedlug szablonu `/cam/realmonitor?channel={channel}&subtype={subtype}`; zalecany podstrumien H.264 ma `subtype=1`. Opcja „Zastap obecna liste kamer” atomowo przełącza serwis z polaczen bezposrednich na wszystkie kanaly jednego NVR. Podglad pozostaje bezlogowaniowy; zmiany ustawien w standalone chroni lokalny klucz z `.secrets/settings_access_key`. Klucz nie jest haslem kamery i nie trafia do przegladarki, dopoki uzytkownik swiadomie nie zatwierdza zmiany.

Safari najlepiej wspolpracuje ze strumieniem H.264. Jezeli rejestrator nadaje H.265, wybierz jego podstrumien H.264. MediaMTX utrzymuje skonfigurowane polaczenia RTSP oraz segmenty HLS w gotowosci, dzieki czemu obraz moze pojawic sie bez oczekiwania na nowy handshake po otwarciu mikroserwisu. Oznacza to staly, kontrolowany ruch osmiu podstrumieni w sieci LAN.

## Telewizor (mozaika 3×3, 0.3.0)

Telewizor z aplikacją Domofon (Android TV) łączy się z usługą sam: pomocnik macOS uruchamia bramę TV na porcie 8091 i ogłasza ją przez mDNS (`_imoucam._tcp`). Telewizor pokazuje sześciocyfrowy kod, który zatwierdzasz w „Ustawienia → Telewizory”. Usługa składa jedną mozaikę 3×3 (8 kamer, środkowe pole to przycisk „Otwórz furtkę”); położenie kamer zmienisz w „Ustawienia → Układ kamer na telewizorze”. Furtka otwiera się przez usługę Domofon — przy pierwszym uruchomieniu usługa prosi hub o sparowanie (kod w logu i w Ustawieniach), a administrator huba zatwierdza go poleceniem `node src/cli.js pair approve <kod> --scopes view,control`.

## Opcjonalny import backupu

Backup rejestratora jest poufny. Skopiuj go lokalnie do ignorowanego katalogu i podaj tylko sciezke wewnatrz kontenera:

```sh
cp /bezpieczna/sciezka/configFileExport.backup data/import/
```

Nastepnie ustaw w `.env` sciezke hosta (Compose zamontuje plik jako sekret read-only):

```dotenv
BOOTSTRAP_BACKUP_FILE_HOST=./data/import/configFileExport.backup
```

Import odbywa sie tylko przy pustym magazynie. Plik jest montowany przez mechanizm sekretow Compose, nie jest kopiowany do obrazu, Git, SBOM ani paczki platformowej. Po potwierdzeniu poprawnego importu usun plik z `data/import/` i przywroc `BOOTSTRAP_BACKUP_FILE_HOST=./data/import/.empty.backup`.

## Kontenery

- `app` — FastAPI, API, build Reacta i bezpieczne proxy HLS; wewnetrzny port 8080;
- `mediamtx` — MediaMTX 1.20.0, prywatne API 9997, HLS 8888 i RTSP 8554, bez portow hosta;
- `camera-data` — nazwany wolumen zaszyfrowanych rekordow kamer.

Oba kontenery dzialaja jako non-root, bez dodatkowych capabilities, Docker socketu, `privileged` i sieci hosta.

## Tryby uruchomienia

Standalone (`PLATFORM_MODE=standalone`) ma publiczny odczyt w zaufanej sieci i lokalna ochrone modyfikacji ustawien. Managed (`PLATFORM_MODE=managed`) korzysta z routingu Portalu pod `/services/imou-camera-viewer/`, JWT, kontekstu iframe, konfiguracji tylko do odczytu, trwalego klucza danych w wolumenie oraz nieblokujacych powiadomien. To ten sam obraz i kod.

Managed Compose znajduje sie w `platform/compose.yaml` i celowo nie zawiera `ports`, bind mountow, top-level `configs`/`secrets` ani etykiet reverse proxy. Portal dostarcza routing, montuje config i wstrzykuje krotkotrwale poswiadczenie powiadomien.

Na Docker Desktop dla macOS Portal izoluje siec pakietu od LAN. W takim wdrozeniu zainstaluj pomocnik hosta poleceniem `./scripts/install_macos_runtime_helper.sh ADRES_NVR 554 18554`, a w konfiguracji Portalu ustaw `RTSP_RELAY_HOST=host.docker.internal` i `RTSP_RELAY_PORT=18554`. Pomocnik nie zna danych logowania; utrzymuje lokalny relay TCP i po odtworzeniu kontenera dolacza tylko MediaMTX do dedykowanej sieci egress.

## Uprawnienia

- `imou-camera-viewer.read` — lista i podglad kamer;
- `imou-camera-viewer.execute` — reczne odswiezenie/test polaczenia;
- `imou-camera-viewer.manage` — dodawanie, edycja, import i usuwanie;
- `imou-camera-viewer.admin` — pelny dostep administracyjny.

## Walidacja i paczka platformowa

```sh
make platform-validate
make platform-package
make platform-conformance-test
make platform-sign SIGNING_KEY=/bezpieczna/sciezka/ed25519-private.pem
```

Domyslna paczka deweloperska jest niepodpisana i zawiera przypiete referencje obrazow w `images/index.json`. Dla wydania offline przekaż `PACKAGE_IMAGES_DIR` z wieloarchitekturowymi archiwami OCI:

```sh
PACKAGE_IMAGES_DIR=/secure/release-images make platform-package
```

Klucz prywatny pozostaje poza repozytorium. `checksums.sha256` jest podpisywany Ed25519, a `signature.ed25519` zawiera kanoniczny Base64 zakonczony pojedyncza nowa linia. `sbom.spdx.json` opisuje zrodla paczki. Produkcyjny pipeline powinien dodatkowo generowac SBOM obrazow (np. Syft) i skanowac je przed podpisaniem.

Gotowe wydanie offline utworz i sprawdz w trybie scislym:

```sh
make platform-release \
  PACKAGE_IMAGES_DIR=/secure/release-images \
  SIGNING_KEY=/secure/ed25519-private.pem
make platform-release-conformance \
  SIGNING_PUBLIC_KEY=/secure/ed25519-public.pem
```

Tryb wydania odczytuje indeksy OCI i wymaga obu obrazow dokladnie dla `linux/amd64` oraz `linux/arm64`. Walidacja sprawdza kompletne pokrycie plikow sumami SHA-256 i kryptograficznie weryfikuje podpis. Klucz publiczny musi byc zaufany przez docelowy Portal.

Oczekiwany kontrakt i SDK w `../portal-platform` nie sa dostepne. Obecny walidator sprawdza wymagane pliki, wersje, JSON Schema, Compose i zakazane ustawienia, ale jego sukces jest tylko wynikiem fallback — nie certyfikacja Portalu Uslug. Szczegoly: [integracja platformowa](docs/PLATFORM_INTEGRATION.md).

## Dokumentacja

- [Architektura](docs/ARCHITECTURE.md)
- [Konfiguracja](docs/CONFIGURATION.md)
- [Integracja z Portalem](docs/PLATFORM_INTEGRATION.md)
- [Dane i backup](docs/DATA_AND_BACKUP.md)
- [Aktualizacja i rollback](docs/UPDATE_AND_ROLLBACK.md)
- [Rozwiazywanie problemow](docs/TROUBLESHOOTING.md)
