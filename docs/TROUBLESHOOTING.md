# Rozwiazywanie problemow

## Usluga nie startuje

Uruchom `docker compose logs app mediamtx` i szukaj `requestId`/`event`, nie kopiuj do zgloszenia sekretow ani RTSP URL. Najczestsze przyczyny to brak `.secrets/` (wykonaj `make bootstrap`), niepoprawny JSON `CONFIG_FILE`, pusta konfiguracja JWT w managed albo wolumen bez praw zapisu dla UID 10001.

## Readiness zwraca 503

`/platform/health/ready` rozroznia magazyn i MediaMTX. Gdy `mediaGateway` jest false, sprawdz `docker compose ps mediamtx` i prywatne API wewnatrz sieci Compose. Nie publikuj portu 9997 jako obejscia. Gdy `storage` jest false, sprawdz wolumen i log startowy szyfrowanego store.

## Kamera jest offline lub brak obrazu

- sprawdz host/port/kanal i wybierz podstrumien H.264;
- sprawdz, czy kontener ma routing do VLAN/VPN kamer;
- upewnij sie, ze rozwiazany IP miesci sie w `CAMERA_ALLOWED_NETWORKS`;
- sprawdz, czy rejestrator dopuszcza kolejna sesje RTSP;
- sproboj transportu TCP przy utracie pakietow Wi-Fi;
- uzyj recznego „Odswiez”, a potem korelacyjnego logu MediaMTX.

Nie testuj przez wklejanie RTSP URL z haslem do logow, issue ani narzedzi analitycznych.

## Wszystkie kamery naraz sa niedostepne na Docker Desktop

Najpierw porownaj `nc -zvw5 ADRES_NVR 554` na Macu z testem z kontenera. Jezeli host laczy sie, a log MediaMTX zawiera `network is unreachable` albo timeout dla kazdej sciezki, problem dotyczy egressu kontenera, nie hasel kamer. W Portalu nie dodawaj `host network`, `privileged` ani socketu Dockera.

Na macOS zainstaluj jednorazowo hostowy pomocnik:

```sh
./scripts/install_macos_runtime_helper.sh ADRES_NVR 554 18554
```

Nastepnie ustaw w panelu konfiguracji Portalu `RTSP_RELAY_HOST=host.docker.internal` i `RTSP_RELAY_PORT=18554`. LaunchAgent sam odtworzy brakujace przyłączenie MediaMTX po aktualizacji lub restarcie kontenera. Stan sprawdzisz przez `launchctl print gui/$(id -u)/pl.imou-camera-viewer.runtime-helper`; log nie zawiera RTSP URL ani danych logowania.

## Dziala na Macu, ale nie na iPhonie

Sprawdz `APP_BIND_ADDRESS=0.0.0.0`, firewall macOS, ten sam LAN/VPN i adres IP Maca zamiast `localhost`. Mixed content zablokuje HTTP stream w portalu HTTPS; w takim przypadku ruch musi isc przez TLS reverse proxy/Portal. Safari wymaga kodeka obslugiwanego przez urzadzenie, zwykle H.264 + AAC.

## UI lub segmenty zwracaja 404 pod Portalem

`BASE_PATH` musi byc dokladnie `/services/imou-camera-viewer/` z koncowym `/`. Sprawdz `runtime-config.js`, assety wzgledne i routing ingress. Nie zmieniaj MediaMTX URL na publiczny — HLS jest proxy'owany przez `/streams/...` pod base path.

## 401 lub 403 w managed

401 oznacza zwykle brak/wygaśnięcie tokenu, zly issuer, audience lub JWKS. 403 oznacza brak wymaganego uprawnienia. Token musi miec issuer `portal-control-api` i audience `imou-camera-viewer`; tokeny innych aplikacji sa celowo odrzucane. Nie dodawaj tokenu do query string.

## Nie mozna zapisac ustawien standalone

Uzyj klucza z lokalnego `.secrets/settings_access_key` tylko w formularzu zatwierdzania zmian. `make bootstrap` nie wyswietla jego wartosci w logu. Jezeli klucz zostal utracony, wygenerowanie nowego zmienia tylko ochrone mutacji, nie klucz szyfrowania kamer; nigdy nie nadpisuj `master_key` przy tej operacji.

## Import backupu nie dziala

Plik musi lezec w `data/import/`, `BOOTSTRAP_BACKUP_FILE_HOST` musi wskazywac jego sciezke hosta, a store musi byc pusty przy imporcie startowym. Compose montuje go jako `/run/secrets/bootstrap_backup`. Nie zmieniaj rozszerzenia ani zawartosci. Blad formatu/limitu jest bezpiecznym odrzuceniem. Nie przesylaj backupu do publicznego issue — zawiera dane dostepowe.

## Walidator informuje o fallback

To oczekiwane, dopoki `../portal-platform/docs/SERVICE_CONTRACT.md`, schematy i oficjalne CLI nie sa dostepne. Lokalny sukces nie oznacza certyfikacji. Uzyj `PORTALCTL_VALIDATE_COMMAND` dopiero ze skladnia potwierdzona przez wlasciciela platformy.
