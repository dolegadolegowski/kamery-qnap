# Imou Camera Viewer 0.5.0

- przełącznik trybu pracy w panelu (Ustawienia → Tryb pracy), działa od razu, bez restartu:
  - **ECO**: mozaiki działają tylko wtedy, gdy telewizor ogląda; małe obciążenie procesora, start obrazu trwa kilka sekund dłużej;
  - **FAST**: mozaika 3×3 i mozaika domofonu są stale połączone z kamerami i kodowane, więc obraz na telewizorze startuje szybciej; procesor pracuje bez przerwy;
- wybór zapisuje się w `/data/performance.json` i zostaje po restarcie i aktualizacji; dopóki nikt nie wybierze trybu, decyduje `MOSAIC_ALWAYS_ON` (`false` = ECO, `true` = FAST);
- hub Domofonu 1.3.1 czyta ten sam plik (`DOMOFON_PERFORMANCE_FILE`), więc tryb obejmuje też podgląd po dzwonku; zmiana trybu nie przerywa trwającego podglądu;
- panel pokazuje, czy obie mozaiki działają i ile rdzeni procesora zużywa cała usługa (`GET /api/performance`).

# Imou Camera Viewer 0.4.0

- obraz dla QNAP-a zawiera też hub Domofonu (furtka i dzwonek, Node 22): działa w tym samym kontenerze na porcie 8090, gdy w woluminie danych jest jego konfiguracja (`DOMOFON_CONFIG`); osobny komputer z hubem nie jest już potrzebny;
- import z `kamery-dane.tar` przyjmuje też pliki huba (`domofon/config.json`, `domofon/state/*.json`) i dokłada je do instalacji, która ma już kamery;
- usługa kamer łączy się z hubem przez `http://127.0.0.1:8090`;
- obrazy Dockera dla Container Station są zapisywane w klasycznym formacie `docker save` (`build/docker_legacy_archive.py`).
- aktualizacje automatyczne na QNAP-ie: drugi kontener aplikacji, `kamery-aktualizator` (`backend/app/updater.py`), sprawdza co 6 h wydania publicznego repozytorium na GitHubie i instaluje nową wersję w oknie 03:00–05:00:
  - instaluje tylko wydania podpisane kluczem Ed25519 właściciela (`release.json` + `release.json.sig`, klucz prywatny poza GitHubem, publiczny w obrazie: `platform/qnap/release-keys/`); obraz pobiera po skrócie (digest) z podpisanego pliku i sprawdza jego etykiety;
  - przed wymianą robi kopię danych (`/data/.aktualizacje/kopie`, 3 ostatnie); gdy nowa wersja nie stanie się zdrowa w 5 min albo nie wytrzyma 90 s, przywraca dane i poprzedni kontener, a wersję oznacza jako złą;
  - po przerwie (restart QNAP-a) dokańcza albo cofa operację, zawsze na podstawie tego, co faktycznie pokazuje Docker; nieoczekiwany błąd aktualizatora niczego nie cofa sam; cofnięcie, którego Docker nie dał dokończyć, jest ponawiane (1, 2, 4… do 15 min) i uznawane za zakończone dopiero po sprawdzeniu, że poprzednia wersja działa pod swoją nazwą; kontener, którego Docker nie umie opisać, nie jest usuwany; dane przywraca się raz, przy zatrzymanej aplikacji (po 3 nieudanych próbach panel podaje plik kopii do ręcznego przywrócenia); nieudane pobranie lub kopia (sieć, dysk) są ponawiane bez limitu, a odrzucana jest tylko wersja, która po uruchomieniu nie działała, także wtedy, gdy kontener poprzedniej wersji ktoś usunął (wtedy `stable` wraca na poprzedni obraz, a ostrzeżenie zostaje w panelu);
  - prywatne albo nieistniejące repozytorium jest zgłaszane jako błąd, a nie jako „wersja aktualna”;
  - tuż przed instalacją wydania widzianego ponad 10 min wcześniej pyta GitHuba jeszcze raz: wydania wycofanego w międzyczasie nie instaluje, a bez połączenia z GitHubem czeka godzinę;
  - na końcu aktualizuje sam siebie (także po aktualizacji dokończonej po restarcie), wyłącznie do obrazu, który sam sprawdził, i dopiero gdy nowy aktualizator potwierdzi poprawny start; zamiana, której Docker nie dał dokończyć, jest ponawiana co 5 min;
  - bez haseł i logowania: GitHub i ghcr.io są czytane anonimowo; stan jest widoczny w panelu (O aplikacji → Aktualizacje, `GET /api/updates`), razem z identyfikatorem klucza podpisu, z którym `make qnap-verify DIR=… KEY=…` porównuje pobrane pliki;
  - wydanie może mieć podpisy kilku kluczy, więc klucz da się wymienić bez ręcznej instalacji (docs/QNAP-RELEASE.md); `make qnap-verify … PUBKEY=plik.pub` sprawdza wydanie nowym kluczem ze starej kopii repozytorium, a samo sprawdzanie działa na Pythonie 3.9+;
- obraz nazywa się teraz `ghcr.io/dolegadolegowski/kamery-qnap` (aplikacja używa znacznika `stable`). Wydanie buduje, wysyła, podpisuje i publikuje komputer właściciela (`make qnap-publish TAG=v…`, `build/release_sign.py`), a GitHub tylko przechowuje kod, obraz i pliki wydania: nie ma na nim kluczy ani tokenów, a jedyny workflow (testy) ma prawo tylko do odczytu (docs/QNAP-RELEASE.md);
- `make public-export`: kopiuje do repozytorium publicznego tylko pliki, które mogą być publiczne, po skanie treści i nazw plików na klucze, tokeny, pliki z sekretami, adresy e-mail, ścieżki domowe, adresy sieci domowej, dane logowania w adresach prawdziwych serwerów i wartości z prywatnych konfiguracji oraz z zaszyfrowanego magazynu kamer (odszyfrowanego tylko w pamięci), także zakodowane inaczej (`build/public_export.py`); pliki spoza gita w kopii publicznej tylko zgłasza, nie kasuje; sprawdza też, że commity w kopii publicznej podpisuje tylko login GitHub z adresem noreply (również hakiem pre-push); `make qnap-publish` sprawdza bez logowania, że repozytorium jest publiczne i że nowe wydanie jest widoczne jako najnowsze; `make qnap-verify DIR=… KEY=…` sprawdza pobrane pliki wydania;
- `make qnap-publish` odmawia, gdy w folderach, z których powstaje obraz, leżą pliki ignorowane przez gita (np. konfiguracja albo dane); `.dockerignore` nie wysyła do budowania plików, które z natury trzymają sekrety; import kopii zapasowej rejestratora próbuje kilku popularnych modeli Imou zamiast jednego;
- PyJWT 2.15.0 (z 2.13.0): poprawki bezpieczeństwa opublikowane w grudniu 2026 (PYSEC-2026-4140…4152, PYSEC-2026-4183, GHSA-pxh4-856f-4h89);
- obraz dostaje przy budowaniu bieżące poprawki bezpieczeństwa Debiana (m.in. OpenSSL, zlib, perl, util-linux); interfejs WWW zbudowany z Vite 6.4.6 i zaktualizowanymi zależnościami bez znanych podatności;
- MediaMTX 1.20.0 zbudowany z Go 1.26.12 i poprawionymi bibliotekami (pion/dtls 3.1.16, golang.org/x/net 0.65.0, x/crypto 0.62.0, x/text 0.45.0);
- klucz szyfrowania danych kamer zapisuje się w całości albo wcale: pierwsze uruchomienie przy pełnym dysku nie zostawia już pustego pliku klucza, przez który aplikacja nie startowała aż do ręcznego usunięcia (pusty plik z takiej awarii jest zastępowany nowym kluczem, uszkodzony nigdy);
- strona `/api/docs` (Swagger UI ładowany z zewnętrznego CDN) jest domyślnie wyłączona; włącza ją `API_DOCS=true`;
- `make qnap-publish` przestawia `stable` jeszcze przed upublicznieniem wydania, więc przerwane uruchomienie wystarczy powtórzyć;
- hub Domofonu jest w repozytorium (`domofon-hub/`, `make domofon-sync` / `domofon-check`).
- obraz instaluje pakiety Pythona z `backend/requirements.lock`: cały zestaw zależności przypięty do wersji i sprawdzany po skrótach (`make requirements-lock`); obrazy bazowe i frontend BuildKit są przypięte po skrótach.

# Imou Camera Viewer 0.3.0

- samodzielny obraz dla QNAP Container Station (`build/Qnap.Dockerfile`, `make qnap-image`): aplikacja i MediaMTX w jednym kontenerze, sieć hosta, panel na porcie 8095, telewizory na porcie 8091;
- telewizory z sieci domowej oglądają mozaikę bez kodu parowania (`TV_OPEN_LAN`); `/tv/api/info` zgłasza to polem `"open"`; w Portalu bez zmian (parowanie jak dotąd);
- `LAN_ONLY`: usługa odpowiada wyłącznie adresom sieci domowej;
- jednorazowy import danych istniejącej instalacji z `IMPORT_DIR/kamery-dane.tar` (klucz, kamery, układ, połączenie z Domofonem);
- `MAIN_LISTEN_PORT`, `FORWARDED_ALLOW_IPS` i `MOSAIC_PRESET` (szybkość kodowania mozaiki) są ustawialne.

# Imou Camera Viewer 0.2.3

- mozaika TV startuje także wtedy, gdy któraś kamera nie działa: pole wyłączonej kamery jest czarne, a pozostałe kamery są widoczne; kamera, z której nie płynie obraz, ma w aplikacji stan „offline” (MediaMTX 1.20 zgłaszał ją jako „online”).

# Imou Camera Viewer 0.2.2

- mozaika TV jest domyślnie stale gotowa (`MOSAIC_ALWAYS_ON`, w Portalu „Mozaika TV zawsze gotowa”): obraz na telewizorze startuje po około sekundzie zamiast ~8 s (otwarcie 8 kamer i pierwsze segmenty HLS przy starcie na żądanie); koszt ok. 0,4 rdzenia procesora; po wyłączeniu przełącznika mozaika działa jak w 0.2.1 (start na żądanie, stop 90 s po zamknięciu).

# Imou Camera Viewer 0.2.1

- mozaika TV: wolne pola i środek rysuje xstack (`fill`), bez źródeł lavfi startujących od t=0 – wcześniej synchronizacja z kamerami (znaczniki czasu zegara ściennego) dławiła wyjście do ~3 kl/s i opóźniała kafelki o minuty; wyjście ma stałe 15 kl/s (`-fps_mode cfr`);
- kafelki wypełniają całe pole 16:9 (podstrumienie 640×480 to ściśnięty obraz 16:9 – wcześniej były zwężone, z czarnymi pasami);
- krótsze sondowanie wejść i większa kolejka (`-thread_queue_size 512`): mniejsze opóźnienie pierwszych kafelków po starcie;
- pomocnik macOS: brama TV bez healthchecku obrazu aplikacji (nie była oznaczana jako „unhealthy”), instalator czeka na wyładowanie usługi przed ponownym załadowaniem (wcześniej `launchctl bootstrap` mógł zwrócić błąd 5).

# Imou Camera Viewer 0.2.0

## Mozaika 3×3 dla telewizora i przycisk furtki

- usługa składa dla telewizora jeden obraz 1920×1080 (mozaika 3×3, 15 kl/s, H.264): 8 kamer dookoła, środkowe pole jest czarne, bo telewizor rysuje tam przycisk „Otwórz furtkę”; ffmpeg działa w kontenerze `app` tylko wtedy, gdy telewizor ogląda (zatrzymuje się po 90 s bez widzów) i jest publikowany do MediaMTX jako ścieżka `tv_mosaic`;
- Ustawienia → „Układ kamer na telewizorze”: edytor 3×3 do zmiany położenia kamer (wybór kamery w polu zamienia ją z polem, w którym była); ściana kamer w przeglądarce ma tę samą kolejność; układ zapisuje się w `/data/layout.json` i przetrwa ponowny import rejestratora (dopasowanie po kanale);
- Ustawienia → „Telewizory”: telewizor sam znajduje usługę (mDNS `_imoucam._tcp`), pokazuje sześciocyfrowy kod, a administrator zatwierdza go tutaj; tokeny telewizorów są przechowywane tylko jako skróty SHA-256 w `/data/tv-devices.json`;
- przycisk furtki otwiera furtkę przez usługę Domofon (hub na Macu, `DOMOFON_HUB_URL`, domyślnie `http://host.docker.internal:8090`): usługa paruje się z hubem jako klient „Kamery Imou” (zakresy view i control), token przechowuje zaszyfrowany w `/data/hub.enc.json`; polecenie otwarcia nigdy nie jest ponawiane automatycznie;
- telewizory łączą się z osobnym, wyłącznie telewizyjnym nasłuchem aplikacji (port 8081, ścieżki `/tv/...`, nagłówek `X-Imou-Device-Token`) przez bramę TV (kontener `imou-camera-viewer-tv-gateway`, port LAN 8091), którą uruchamia pomocnik macOS z obrazu aplikacji; trasa Portalu (8080) pozostaje bez zmian;
- pomocnik macOS dołącza teraz także kontener `app` do sieci `imou-camera-egress` (alias `imou-camera-viewer-app`), uruchamia bramę TV, ogłasza ją przez mDNS, łapie `asyncio.TimeoutError` w Pythonie 3.9 i ogranicza powtarzane ostrzeżenia (log nie rośnie już o setki tysięcy linii przy wyłączonym Dockerze);
- zasoby kontenerów: `cpu` 2.0 (dekodowanie 8 podstrumieni i kodowanie mozaiki); obraz `app` zawiera ffmpeg z Debiana.

## Migracja

Brak migracji danych. Nowe pliki w wolumenie: `layout.json`, `tv-devices.json`, `hub.enc.json`. Po aktualizacji uruchom ponownie instalator pomocnika (`scripts/install_macos_runtime_helper.sh ADRES_NVR 554 18554`), aby powstała brama TV.

## Wycofanie

Wersja 0.1.10 ignoruje nowe pliki i działa jak wcześniej. Po wycofaniu pomocnik usuwa bramę TV (obraz 0.1.10 nie ma etykiety `pl.imou-camera-viewer.tv-gateway`), a telewizor pokaże brak połączenia.

# Imou Camera Viewer 0.1.10

## Origin Portalu bez zaszytego adresu

- usunieto zaszyty w `platform/compose.yaml` adres Portalu (`PLATFORM_ORIGIN`); po zmianie adresu Portalu UI odrzucalo `postMessage`, nie zglaszalo gotowosci i nie otrzymywalo tokenu dla `/api/session`;
- backend przyjmuje origin z wstrzykiwanego przez Portal `PLATFORM_PORTAL_ORIGIN` (renderowanego z `PORTAL_PUBLIC_URL`); `PLATFORM_ORIGIN` pozostaje zgodnym wstecz ustawieniem standalone i przegrywa z wartoscia operatora;
- w trybach wspolnego originu (`PLATFORM_INTEGRATION_MODE=trusted-lan` lub `disabled`) adapter SDK przyjmuje wiadomosci od wlasnego `window.location.origin`, bo Portal laduje ramke ze wzglednej sciezki `/services/imou-camera-viewer/`; w trybie `isolated` wymagany jest dokladny `PLATFORM_PORTAL_ORIGIN`;
- walidator paczki odrzuca managed Compose, ktory ustawia origin Portalu;
- format szyfrowanego magazynu, dane kamer, most RTSP, pomocnik macOS i MediaMTX 1.20.0 pozostaja bez zmian.

## Migracja

Migracja danych nie jest wymagana. Aktualizacja przez Portal odtwarza kontenery `app` i `mediamtx` z zachowaniem wolumenu `camera-data`. Pomocnik macOS (`pl.imou-camera-viewer.runtime-helper`) w ciagu kilku sekund ponownie dolacza nowy kontener MediaMTX do sieci `imou-camera-egress`.

## Rollback

Przywroc paczke 0.1.9. Format danych jest zgodny, ale 0.1.9 dziala w Portalu wylacznie pod dawnym, zaszytym adresem Portalu.

# Imou Camera Viewer 0.1.9

## Samonaprawiajacy dostep do NVR na macOS

- dodano opcjonalny, pozbawiony danych logowania most RTSP przez `host.docker.internal`, gdy Docker Desktop nie moze bezposrednio polaczyc sie z LAN;
- dodano hostowy pomocnik macOS, ktory utrzymuje loopback-only relay TCP i po odtworzeniu kontenera automatycznie dolacza tylko MediaMTX do dedykowanej sieci egress;
- walidacja hosta mostu odrzuca URL, dane uwierzytelniajace, loopback i niebezpieczne adresy;
- format szyfrowanego magazynu, dane ośmiu kamer, uklad 3/2/1 i MediaMTX 1.20.0 pozostaja bez zmian.

## Migracja

Migracja danych nie jest wymagana. Na Docker Desktop dla macOS operator jednorazowo instaluje `scripts/install_macos_runtime_helper.sh`, ustawia w Portalu `RTSP_RELAY_HOST=host.docker.internal` i pozostawia domyslny `RTSP_RELAY_PORT=18554`. Na hostach z natywnym routingiem do kamer oba pola pozostaja puste/domyslne i polaczenie jest bezposrednie.

## Rollback

Zatrzymaj 0.1.9 i przywroc paczke 0.1.8. Format danych jest zgodny. Przed rollbackiem wyczysc `RTSP_RELAY_HOST` w konfiguracji Portalu albo pozostaw pomocnik do czasu ponownego wdrozenia 0.1.9. Pomocnik mozna zatrzymac poleceniem `scripts/uninstall_macos_runtime_helper.sh`.

# Imou Camera Viewer 0.1.8

## Zgodnosc strumieni NVR

- HLS korzysta z fMP4, dzieki czemu sciana kamer obsluguje kanal H.265 bez awarii muxera MPEG-TS;
- zachowano uklad trzech kolumn na komputerze, dwoch na mniejszym ekranie i jednej na telefonie;
- wszystkie osiem rekordow NVR, ich zaszyfrowane dane i wolumen pozostaja bez zmian.

## Migracja

Nie jest wymagana. Portal odtwarza tylko kontenery z nowa konfiguracja HLS i zachowuje `camera-data`.

## Rollback

Zatrzymaj 0.1.8 i przywroc paczke 0.1.7. Dane nie wymagaja odtworzenia, ale kanal H.265 ponownie nie bedzie zgodny z HLS MPEG-TS.

# Imou Camera Viewer 0.1.7

## Responsywna sciana kamer

- domyslny widok komputerowy wyswietla trzy automatycznie dopasowane strumienie w rzedzie;
- mniejsze ekrany korzystaja z dwoch kolumn, a telefony z jednej kolumny na pelna szerokosc;
- obrazy nadal tworza jedna bezszwowa sciane bez odstepow i kart;
- dane NVR, rekordy kamer, format magazynu i sposob szyfrowania pozostaja bez zmian.

## Migracja

Nie jest wymagana. Aktualizacja zachowuje wolumen `camera-data`, klucz master i wszystkie osiem kanalow NVR.

## Rollback

Zatrzymaj 0.1.7 i przywroc paczke 0.1.6. Odtwarzanie snapshotu danych nie jest wymagane, poniewaz wydanie nie zapisuje nowego formatu danych.

# Imou Camera Viewer 0.1.6

## Szybszy podglad z jednego NVR

- MediaMTX utrzymuje polaczenia RTSP i muxery HLS w gotowosci, aby obraz byl dostepny natychmiast po otwarciu mikroserwisu;
- formularz rejestratora domyslnie tworzy osiem kanalow Dahua/Imou i moze atomowo zastapic dotychczasowa liste kamer;
- ekran glowny jest bezszwowa sciana wideo 4x2 na komputerze, bez kart i przerw pomiedzy obrazami;
- zmniejszono bufor startowy i przyspieszono ponowne proby natywnego HLS w Safari;
- dane dostepowe nadal sa szyfrowane w wolumenie i nie wracaja w API ani nie trafiaja do przegladarki.

## Migracja

Format danych nie ulega zmianie. Przed uzyciem opcji zastapienia listy zachowaj snapshot wolumenu `camera-data`. Stale przygotowywanie osmiu podstrumieni zwieksza ruch w prywatnej sieci kamer.

## Rollback

Zatrzymaj 0.1.6 i przywroc paczke 0.1.5. Snapshot danych jest potrzebny tylko wtedy, gdy lista kamer zostala jawnie zastapiona z poziomu formularza NVR.

# Imou Camera Viewer 0.1.5

## Bezpieczenstwo i utrzymanie

- zaktualizowano MediaMTX z 1.19.3 do 1.20.0 oraz powtorzono kompilacje z przypietego kodu wydania i Go 1.26.6, usuwajac wykryte zaleznosci Go z poprawkami bezpieczenstwa;
- odswiezono obraz wykonawczy Pythona i zaleznosci kryptograficzne;
- CI skanuje oba obrazy i tworzy SBOM po udanym skanie;
- brak migracji danych kamer i zmian nieodwracalnych.

## Migracja

Nie jest wymagana. Zachowaj poprzednia paczke i snapshot wolumenu `camera-data` przed aktualizacja.

## Rollback

W razie problemu zatrzymaj 0.1.5, przywroc poprzednia paczke i snapshot wolumenu utworzony przed aktualizacja.

# Imou Camera Viewer 0.1.4

- Przelaczono HLS na stabilny wariant MPEG-TS, aby podglad dzialal przewidywalnie w Safari na iPhone i macOS takze przez prywatny Portal HTTP.

- Usunieto ustawienie fragmentow LL-HLS, ktore powodowalo ostrzezenia o zmiennej dlugosci czesci i ryzyko bledow odtwarzania w iOS.

- Dodano bezpieczny import zaszyfrowanego backupu Dahua/Imou bezposrednio z ustawien oraz obsluge portalowego uprawnienia administratora `*`.

- Dostosowano osadzony frontend do protokolu sesji `portal.platform/v1`, lacznie z bezpieczna wymiana krotkotrwalego tokenu na ciasteczko HTTP-only.

- Poprawiono sciezke konfiguracji zarzadzanej na `/run/portal-config/config.json`, zgodna z mechanizmem montowania Portalu Uslug.

- Podpis paczki `signature.ed25519` jest zapisywany jako kanoniczny Base64 zgodny z walidatorem Portalu.
- Managed Compose korzysta z konfiguracji i poswiadczenia powiadomien wstrzykiwanych przez Portal, bez niedozwolonych sekcji `configs`/`secrets`.
- Serwisy dziela wymagana przez Portal izolowana siec wewnetrzna; przy docelowym wdrozeniu operator dolacza tylko MediaMTX do dedykowanego mostu wychodzacego kamer LAN, bez publikowania portow.
- Klucz szyfrowania danych kamer w managed jest tworzony atomowo jako `/data/master.key` z prawami 0600 i zachowywany w trwalym wolumenie.
- Panel konfiguracji Portalu zawiera wyłącznie ustawienia odświeżania i allowlisty sieci; wewnętrzna tożsamość JWT oraz ścieżki poświadczeń nie są edytowalne.

Wydanie naprawcze instalacji uslugi.

## Funkcje

- responsywna siatka podgladu kamer dla macOS i iPhone;
- odswiezanie oraz strumieniowanie HLS przez wewnetrzny MediaMTX 1.19.3;
- dodawanie, edycja i usuwanie kamer bez ujawniania danych dostepowych w przegladarce;
- szyfrowanie danych uwierzytelniajacych w wolumenie aplikacji;
- tryb standalone i managed, routing pod `BASE_PATH` oraz osadzenie w iframe;
- endpointy zdrowia, wersji i metadanych Portalu Uslug;
- ograniczenia sieci kamer chroniace przed SSRF.

## Aktualizacja i migracje

To wydanie tworzy nowy wolumen danych. Nie ma migracji z poprzednich wersji ani zmian nieodwracalnych.

## Rollback

Zatrzymaj wersje 0.1.4 i odtworz snapshot wolumenu wykonany przed aktualizacja. Szczegoly zawiera `docs/UPDATE_AND_ROLLBACK.md`.
