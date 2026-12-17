# Wydawanie wersji obrazu QNAP (dla właściciela)

Zasada: **GitHub nie ma żadnych kluczy, haseł, loginów ani tokenów i niczego nie buduje.** W repozytorium jest tylko kod i publiczny klucz podpisu. Na GitHubie działają tylko testy (`.github/workflows/ci.yml`), z uprawnieniem wyłącznie do odczytu. Obraz buduje, wysyła, podpisuje i publikuje komputer właściciela. Aktualizator na QNAP-ie instaluje tylko wydanie, którego `release.json` ma poprawny podpis.

## Raz, na komputerze właściciela

1. **Środowisko Pythona** w repozytorium roboczym: `make dev-install`. Skrypty wydania potrzebują pakietu `cryptography` z `.venv`. W kopii publicznej zrób to samo po pierwszym `make public-export` (dopiero wtedy jest w niej `Makefile`). `make public-export` nie usuwa `.venv` ani `dist/` z kopii publicznej.
2. **Klucz podpisu:** `.venv/bin/python build/release_sign.py keygen`.
   - Klucz prywatny zapisuje się poza repozytorium (`KAMERY_RELEASE_KEY`, domyślnie `~/.config/kamery-release/signing-ed25519.pem`, tryb 600). **Zrób jego kopię offline.** Bez niego żadna nowa wersja nie trafi do aktualizatorów.
   - Klucz publiczny trafia do `platform/qnap/release-keys/`. Wgraj go do repozytorium; jest wbudowany w obraz. Jego identyfikator (16 znaków) panel pokazuje w karcie O aplikacji → Aktualizacje.
3. **GitHub CLI** zalogowany na konto właściciela, z prawem zapisu pakietów:

   ```
   gh auth login
   gh auth refresh -h github.com -s write:packages
   ```

4. **Docker → ghcr.io.** Token zostaje w pęku kluczy systemu, a nie w repozytorium:

   ```
   gh auth token | docker login ghcr.io -u KONTO-GITHUB --password-stdin
   ```

5. **Publiczny pakiet.** Pakiet `ghcr.io/KONTO/kamery-qnap` po pierwszym wysłaniu jest prywatny, a QNAP pobiera obraz bez logowania. Zmień jego widoczność na publiczną: GitHub → Packages → `kamery-qnap` → Package settings → Change visibility → Public. `make qnap-publish` sprawdza to tak jak QNAP: pyta ghcr.io bez logowania. Jeśli pakiet jest prywatny, zatrzymuje się i podaje link do ustawień.
6. **Repozytorium publiczne i jego kopia robocza.** Na GitHubie utwórz repozytorium o nazwie dokładnie `kamery-qnap` (ta nazwa jest wpisana w `docker-compose.yml` i w obrazie), jako **Public** i puste (bez README). QNAP czyta wydania bez logowania, a repozytorium prywatne wyglądałoby dla niego jak repozytorium bez wydań. `make qnap-publish` sprawdza to tak jak QNAP i się zatrzymuje, jeśli repozytorium nie da się odczytać bez logowania. W ustawieniach repozytorium (Settings → Code security) włącz *Secret scanning* i *Push protection*. Sklonuj je jako `PUBLIC_DIR`. Commity muszą mieć login GitHub i adres noreply, nie imię i nazwisko z konta komputera:

   ```
   git config user.name KONTO-GITHUB
   git config user.email ID+KONTO-GITHUB@users.noreply.github.com
   ```

   `make public-export` sprawdza te ustawienia i historię kopii publicznej (także autorów tagów z opisem), zanim cokolwiek do niej skopiuje, i instaluje w niej hak `pre-push`, który odmawia wysłania commitów z innymi danymi. Jeśli kopia ma już własny hak `pre-push` (albo ustawione `core.hooksPath`), eksport go nie zmienia, tylko się zatrzymuje i podaje linię do dopisania. `make qnap-publish` sprawdza historię jeszcze raz.
7. **`local.mk`** w repozytorium roboczym. Ten plik nie trafia do gita. Wpisz w nim:
   - `DOMOFON_SOURCE`: pełna ścieżka (bez `~`) do kopii roboczej huba Domofonu, czyli folderu z `src/`;
   - `PUBLIC_DIR`: kopia robocza repozytorium publicznego;
   - `PRIVATE_JSON`: prawdziwe pliki konfiguracji. Eksport czyta z nich poufne wartości tylko do pamięci i sprawdza, czy nie ma ich w publikowanych plikach, także w postaci zakodowanej w URL-u albo w JSON-ie;
   - `PRIVATE_SUBNET`: sieć domowa, np. `10.0.0.` albo `10.0.0.0/24`. Żaden adres z tej sieci nie może trafić do publicznego repozytorium. Cztery liczby bez maski (`10.0.0.0`) to jeden adres, więc eksport ich nie przyjmie;
   - `PRIVATE_STORE` (zalecane): zaszyfrowany magazyn aplikacji kamer, czyli folder z paczkami `kamery-dane*.tar` (albo folder z `master.key` i plikami `*.enc.json`). Eksport odszyfrowuje go tylko w pamięci i sprawdza także użytkowników i hasła kamer oraz token huba;
   - `PRIVATE_ALLOW` (opcjonalnie): prywatny plik ze skrótami SHA-256 wartości, które mogą się pojawić w publikowanych plikach, bo nie są poufne (np. wartość domyślna, którą zawiera też kod). Skrót: `printf %s 'WARTOŚĆ' | shasum -a 256`.

   Bez `PRIVATE_JSON` i `PRIVATE_SUBNET` eksport się nie uruchomi.

## Każde wydanie

1. **Repozytorium robocze:**
   - podbij wersję: `backend/app/version.py`, `Makefile` (`APP_VERSION`), `frontend/package.json`, `.github/workflows/ci.yml`, `build/Qnap.Dockerfile` (`ARG APP_VERSION`) i miejsca, które wskaże `grep -rn 'STARA.WERSJA'`;
   - po zmianie `backend/requirements.txt` uruchom `make requirements-lock` i przejrzyj zmiany w `backend/requirements.lock`. Obraz instaluje tylko pakiety z tego pliku, każdy sprawdzany po skrócie;
   - dopisz `platform/release-notes.md`;
   - uruchom `make domofon-sync`, jeśli hub Domofonu się zmienił, a potem `make test lint typecheck domofon-test`.
2. **`make public-export`.** Najpierw sprawdza, czy `domofon-hub/` zgadza się z `DOMOFON_SOURCE`, a w kopii publicznej: tożsamość commitów (krok 6 wyżej). Potem kopiuje do `PUBLIC_DIR` pliki, które mogą być publiczne (bez tych z `build/public-export.exclude`). Wcześniej skanuje ich treść i nazwy i zatrzymuje się na:
   - kluczach prywatnych, tokenach i plikach, które z natury trzymają sekrety (`*.key`, `*.pem`, `master.key`, `kamery-dane*`, `.netrc`, `.npmrc`, `.git-credentials` itp.);
   - adresach e-mail;
   - ścieżkach katalogu domowego;
   - adresach sieci domowej;
   - użytkowniku i haśle w adresie URL prawdziwego serwera (przykłady z `localhost`, `example.com` albo adresami testowymi są dozwolone);
   - wartościach z `PRIVATE_JSON` i `PRIVATE_STORE`, także zakodowanych inaczej niż w konfiguracji (URL, JSON), z adresów URL (użytkownik, hasło, sekretne parametry) i z nagłówków `Authorization`;
   - dowiązaniach symbolicznych.

   `PUBLIC_DIR` jest lustrem repozytorium roboczego: zmienione pliki są nadpisywane, a pliki z commitów, których eksport już nie zawiera, są usuwane (eksport wypisuje ich nazwy, a git je pamięta). Wszystkie zmiany rób więc w repozytorium roboczym, nie w kopii publicznej ani na stronie GitHuba. Plików spoza gita eksport nie kasuje: zgłasza te, które zostałyby dodane do commitu, i wtedy kończy się błędem. Przenieś je poza kopię publiczną.
3. **Kopia publiczna:** przy pierwszym wydaniu uruchom w niej raz `make dev-install`. Przejrzyj zmiany (`git status`, `git diff`), potem:

   ```
   git add -A && git commit -m "Kamery QNAP X.Y.Z" && git tag vX.Y.Z && git push origin main vX.Y.Z
   ```

4. **`make qnap-publish TAG=vX.Y.Z`** w kopii publicznej. Skrypt `build/release_sign.py publish`:
   1. sprawdza, że kopia jest czysta (także że w folderach, z których powstaje obraz, nie ma plików ignorowanych przez gita, np. konfiguracji albo danych), że `HEAD` to tag, że tag jest na GitHubie, że commity mają tylko login i adres noreply i że repozytorium da się odczytać bez logowania;
   2. buduje obrazy i pliki wydania (`make qnap-release`) oraz wysyła obraz amd64 do ghcr.io;
   3. sprawdza etykiety wysłanego obrazu i to, że da się go pobrać bez logowania;
   4. zapisuje `release.json`: skrót wysłanego obrazu, commit i skróty plików wydania. Podpisuje go (`release.json.sig`);
   5. pokazuje podsumowanie i pyta o zgodę;
   6. przestawia tag obrazu `stable` i dopiero potem upublicznia wydanie na GitHubie (przerwane w tym miejscu uruchomienie wystarczy powtórzyć);
   7. sprawdza bez logowania, że GitHub podaje to wydanie jako najnowsze, czyli że QNAP je zobaczy.

   Do wydania trafia wyłącznie sześć plików: obraz `.tar`, `docker-compose.yml`, `INSTRUKCJA.md`, `release.json`, `release.json.sig` i `SHA256SUMS`. Jeśli w `dist/qnap-X.Y.Z` jest cokolwiek innego, skrypt się zatrzymuje. **Nigdy nie kładź tam `kamery-dane.tar`.** Ten plik zawiera hasła i zostaje poza repozytorium i poza wydaniami.
5. **QNAP:** aktualizator dowiaduje się o wydaniu przy najbliższym sprawdzeniu: co `UPDATE_CHECK_HOURS` godzin (domyślnie 6) oraz zawsze na początku okna instalacji. Instaluje je w tym oknie (domyślnie 03:00–05:00). Jeśli niedawna próba się nie udała, następna jest najwcześniej po godzinie. Stan widać w panelu kamer: O aplikacji → Aktualizacje.

## Gdy wydanie okaże się złe

**Zanim zacznie się okno instalacji** (domyślnie 03:00) wydanie da się zatrzymać:

1. Na GitHubie usuń wydanie albo oznacz je jako szkic lub wersję wstępną (*pre-release*). Aktualizator pyta tylko o najnowsze zwykłe wydanie, więc znowu zobaczy poprzednie i niczego nie zainstaluje. Tuż przed instalacją pyta GitHuba jeszcze raz, jeśli wydanie widział ponad 10 minut wcześniej. Gdy wtedy nie może się z GitHubem połączyć, nic nie instaluje i próbuje ponownie za godzinę.
2. Przestaw tag obrazu `stable` z powrotem na poprzednią wersję, żeby nowe instalacje jej nie pobierały: `docker buildx imagetools create -t ghcr.io/KONTO/kamery-qnap:stable ghcr.io/KONTO/kamery-qnap@SKRÓT-POPRZEDNIEJ-WERSJI` (skrót jest w `release.json` poprzedniego wydania).

**Tam, gdzie zła wersja już się zainstalowała,** wydaj szybko nowszą, poprawioną wersję: aktualizator nigdy nie instaluje wersji starszej od działającej. Na QNAP-ie, na którym zła wersja nie wystartowała albo nie przeszła okresu próbnego, aktualizator już przywrócił poprzednią.

## Wymiana klucza podpisu

Aktualizator przyjmuje wydanie, jeśli podpisał je którykolwiek klucz wbudowany w jego obraz. Wydanie może mieć kilka podpisów.

1. Utwórz nowy klucz w innym pliku: `KAMERY_RELEASE_KEY=~/.config/kamery-release/nowy.pem .venv/bin/python build/release_sign.py keygen`. Wgraj nowy klucz publiczny do repozytorium, a stary zostaw.
2. Wydawaj wersje podpisane **obydwoma** kluczami: `KAMERY_RELEASE_KEY=~/.config/kamery-release/signing-ed25519.pem:~/.config/kamery-release/nowy.pem make qnap-publish TAG=…`. Każde takie wydanie przyjmie zarówno aktualizator ze starym kluczem, jak i ten z nowym. `make qnap-publish` odmawia, dopóki nie podpisuje każdy klucz z `platform/qnap/release-keys/`.
3. Podpisuj obydwoma kluczami, dopóki każdy QNAP nie pokaże w panelu nowego klucza (O aplikacji → Aktualizacje). QNAP, który przegapił wydanie przejściowe, nadal przyjmie następne.
4. Dopiero potem usuń stary klucz publiczny z repozytorium i podpisuj tylko nowym: `KAMERY_RELEASE_KEY=~/.config/kamery-release/nowy.pem make qnap-publish TAG=…`. Możesz też przenieść stary plik klucza do kopii offline i zmienić nazwę `nowy.pem` na `signing-ed25519.pem`; wtedy wystarczy samo `make qnap-publish TAG=…`.

## Sprawdzenie pobranych plików

`make qnap-verify DIR=folder KEY=identyfikator` sprawdza podpis `release.json` i skróty pobranych plików wydania. Użyj tego przed ręcznym importem obrazu.

Identyfikator klucza weź spoza repozytorium, z panelu działającej aplikacji (O aplikacji → Aktualizacje). To chroni przed kluczem podmienionym w świeżo pobranej kopii repozytorium, ale nie przed podmienionym skryptem: ktoś, kto przejąłby konto, mógłby zmienić i skrypt, i klucze. Uruchamiaj więc to polecenie z kopii, której ufasz: z własnej kopii roboczej albo z kopii ustawionej na commit sprawdzony wcześniej.

Po wymianie klucza taka kopia nie zna nowego klucza, więc prawdziwe wydanie wyglądałoby na niepodpisane. Dodaj wtedy `PUBKEY=plik.pub`: plik klucza z `platform/qnap/release-keys/` nowego wydania. Skrypt przyjmie go tylko wtedy, gdy jego identyfikator jest taki sam jak `KEY` z panelu. Do samego sprawdzania wystarczy Python 3.9 lub nowszy z pakietem `cryptography`.

Polecenie zgłasza błąd, gdy któregoś pliku brakuje pod dokładną nazwą (np. przeglądarka zmieniła nazwę na `… (1).tar`). Część plików sprawdzisz celowo poleceniem `.venv/bin/python build/release_sign.py verify folder --key identyfikator --partial`.
