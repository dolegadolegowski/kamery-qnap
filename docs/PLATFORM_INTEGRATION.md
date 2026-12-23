# Integracja z Portalem Uslug

## Routing i iframe

Manifest publikuje UI pod `/services/imou-camera-viewer/` i API przez serwis `app` na porcie 8080. Backend obsluguje `BASE_PATH` bez zalozenia `/`; statyczne assety, routing SPA, API, proxy HLS i linki dzialaja pod ta sciezka. Wewnetrzne probe platformowe pozostaja dostepne jako `/platform/*`.

Frontend wysyla `platform:ready`, odbiera jezyk, motyw, uzytkownika, uprawnienia, token uslugi i kontekst konfiguracji, a nastepnie aktualizuje tytul widoku. Wiadomosci sa przyjmowane tylko z dokladnego originu Portalu: w trybie `isolated` jest to wstrzykiwany przez Portal `PLATFORM_PORTAL_ORIGIN`, a w trybach wspolnego originu (`trusted-lan`, `disabled`) wlasny `window.location.origin` ramki, ktora Portal laduje ze wzglednej sciezki. Paczka nie zawiera zaszytego adresu Portalu, wiec zmiana `PORTAL_PUBLIC_URL` nie wymaga nowego wydania. Token jest trzymany w pamieci, odswiezany protokolem Portalu, przekazywany w naglowku `Authorization` i nie trafia do URL ani trwalego `localStorage`. Poza iframe adapter przechodzi do standalone.

Sciezki wskazane w zadaniu, `../portal-platform/packages/platform-sdk-js` i `../portal-platform/packages/platform-sdk-python`, nie istnieja. Dlatego wydanie zawiera cienki adapter protokolu `postMessage`, a nie import nieistniejacego pakietu. Po udostepnieniu oficjalnego SDK adapter nalezy zastapic, zachowujac testy originu, odswiezenia tokenu, tytulu i fallback standalone.

## Autoryzacja

Backend managed weryfikuje podpis JWT przez wewnetrzny JWKS Portalu, `issuer=portal-control-api`, `audience=imou-camera-viewer`, `exp` i `sub`. Akceptowane uprawnienia:

| Operacja | Uprawnienie |
| --- | --- |
| lista, status i strumien | `imou-camera-viewer.read` |
| reczny refresh/test | `imou-camera-viewer.execute` |
| CRUD kamer, rejestrator i import | `imou-camera-viewer.manage` |
| pelna administracja | `imou-camera-viewer.admin` |

Backend jest zrodlem decyzji; ukryty przycisk w UI nie jest kontrola bezpieczenstwa. Token innej uslugi, wygasly, bez podpisu lub bez uprawnienia jest odrzucany.

## Endpointy platformowe

- `GET /platform/health/live` — proces obsluguje HTTP;
- `GET /platform/health/ready` — magazyn jest gotowy i MediaMTX odpowiada;
- `GET /platform/version` — bezpieczne `serviceId` i `version`;
- `GET /platform/metadata` — nazwa, API/contract version i capabilities bez danych poufnych.

Kazda odpowiedz API ma identyfikator korelacji. Logi sa strukturalnym JSON z timestamp, level, serviceId, version, requestId i opcjonalnym userId/event; hasla, tokeny i RTSP credentials sa redagowane.

## Powiadomienia

Istotne przejscia (np. kamera offline/online, poprawny import) moga wysylac powiadomienie do wewnetrznego `PLATFORM_NOTIFICATIONS_URL` z idempotency/deduplication key. Klient ma ograniczony timeout i liczbe prob, nieograniczona kolejka nie jest tworzona, a blad Portalu nie zmienia wyniku operacji glownej. `SERVICE_TOKEN_FILE` wskazuje wylacznie `/run/portal-secrets/notification_credential`, ktory Portal montuje do serwisu `app`.

## Compose managed

`platform/compose.yaml` nie publikuje portow, nie montuje sciezek hosta, nie zawiera Docker socketu, `privileged`, host network, top-level/per-service `configs` lub `secrets` ani etykiet routera. `app` i MediaMTX dziela zadeklarowana siec `service` z `internal: true`, czego wymaga walidator Portalu. Portal tworzy ingress, montuje konfiguracje wskazana w manifeście i wstrzykuje wlasne poswiadczenie powiadomien. Obrazy maja jawne wersje: `imou-camera-viewer:0.5.0` oraz `imou-camera-viewer-mediamtx:1.20.0`. Drugi obraz jest powtarzalna kompilacja kodu MediaMTX 1.20.0 z przypietego commitu wydania, Go 1.26.12 i wersji bibliotek z poprawkami bezpieczenstwa (pion/dtls, golang.org/x/net, x/crypto, x/text), sprawdzanych w bazie sum.golang.org.

Biezaca wersja Portalu odrzuca kazda nie-wewnetrzna siec zadeklarowana w `.mspkg`. Na Docker Desktop dla macOS uzyj `scripts/install_macos_runtime_helper.sh ADRES_NVR 554 18554`, a w ustawieniach Portalu ustaw `RTSP_RELAY_HOST=host.docker.internal` oraz `RTSP_RELAY_PORT=18554`. Pomocnik dziala jako LaunchAgent uzytkownika, nasluchuje tylko na loopback hosta, nie zna hasel i automatycznie po restarcie/re-kreacji dolacza wylacznie kontener `mediamtx` do mostu `imou-camera-egress`. Kontener `app` pozostaje w sieciach Portalu. Nie jest uzywany Docker socket wewnatrz paczki ani kontenera.

Na serwerze Linux z natywnym, kontrolowanym egress do VLAN kamer pozostaw pola relay puste i zapewnij MediaMTX trase na poziomie operatora. Pomocnik macOS jest rozwiazaniem dla lokalnego hosta Portalu, a nie ukrytym obejściem zasad Compose paczki.

## Status walidacji

Kontrakt, schematy i `portalctl` nie sa dostepne w `../portal-platform`. `make platform-validate` wykonuje konserwatywny fallback: kontroluje komplet plikow, wersje, JSON Schema/defaults, parsowalnosc Compose i zakazane opcje. `make platform-conformance-test` dodatkowo sprawdza checksumy paczki i — gdy ustawiono `CONFORMANCE_BASE_URL` — odpowiedzi dzialajacej uslugi.

Ten wynik nie jest oficjalna certyfikacja. Gdy narzedzia beda dostepne:

```sh
PORTALCTL_VALIDATE_COMMAND='portalctl <oficjalna-komenda-z-kontraktu>' make platform-validate
CONFORMANCE_BASE_URL=https://portal.example/services/imou-camera-viewer make platform-conformance-test
```

Dokladna skladnia musi pochodzic z rzeczywistego kontraktu; projekt celowo jej nie zgaduje.
