# Aktualizacja i rollback

## Zasady

Usluga nigdy nie aktualizuje wlasnego kontenera. Portal albo operator Compose pobiera podpisane wydanie, weryfikuje checksumy/SBOM, wykonuje snapshot wolumenu, uruchamia nowy obraz i ocenia readiness oraz scenariusz podgladu. Wersje sa SemVer i maja przypiete tagi; `latest` jest zabroniony.

## Procedura wydania

1. Zaktualizuj wersje we wszystkich miejscach wymienionych w `AGENTS.md` i release notes.
2. Uruchom lint, typecheck, testy i `make platform-validate`.
3. Zbuduj obrazy dla `linux/amd64` i `linux/arm64`, wygeneruj ich SBOM i raport skanu.
4. Umiesc wieloarchitekturowe archiwa OCI i SBOM-y obrazow w bezpiecznym `PACKAGE_IMAGES_DIR`.
5. Wykonaj `make platform-release PACKAGE_IMAGES_DIR=... SIGNING_KEY=...`; tryb scisly wymaga obu obrazow dla `linux/amd64` i `linux/arm64` oraz podpisuje `checksums.sha256` kluczem Ed25519.
6. Wykonaj `make platform-release-conformance SIGNING_PUBLIC_KEY=...`, a nastepnie conformance na staging, sprawdz `/platform/health/ready` i otworz co najmniej jeden strumien w Safari. Klucz publiczny musi byc zarejestrowany jako zaufany w Portalu.

## Aktualizacja

Przed zmiana zatrzymaj zapisy ustawien i utworz spójny snapshot `camera-data` oraz kopie odpowiadajacego mu klucza master. Zachowaj poprzednia `.mspkg` i digest obrazu. Uruchom nowa wersje, czekaj na readiness, potem sprawdz liste kamer, odszyfrowanie rekordow, status MediaMTX i HLS pod `BASE_PATH`.

W 0.1.9 nie ma migracji formatu danych ani zmian nieodwracalnych. Wydanie dodaje opcjonalny relay RTSP i pomocnik hosta macOS, zachowujac uklad 3/2/1 oraz HLS fMP4. Rollback do 0.1.8 nie zmienia rekordow kamer ani klucza szyfrowania; przed rollbackiem wyczysc `RTSP_RELAY_HOST` lub pozostaw pomocnik do ponownego wdrozenia 0.1.9. Przyszle zmiany formatu danych musza stosowac expand/migrate/contract: najpierw format zgodny wstecz, potem atomowa migracja z backupem, a usuniecie starego formatu dopiero w kolejnym wydaniu.

## Rollback

1. Zatrzymaj nowa wersje, aby nie powstawaly dalsze zapisy.
2. Przywroc poprzedni obraz/Compose.
3. Jezeli nowa wersja zmienila dane, przywroc snapshot wolumenu i dokladnie ten sam klucz master.
4. Uruchom poprzednia wersje i sprawdz liveness, readiness oraz kontrolny strumien.
5. Zachowaj logi z identyfikatorem korelacji, ale usun z raportu wszelkie sekrety.

Nie kopiuj samego `cameras.enc.json` bez klucza i nie zastępuj klucza przed poprawnym re-encryption — dane stana sie nieodwracalnie nieczytelne.
