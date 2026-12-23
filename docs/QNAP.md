# Kamery i Domofon na QNAP-ie (Container Station)

Jedna aplikacja `kamery` w Container Station (QNAP z procesorem x86-64). Ma dwa kontenery:
- `kamery`:
  - podgląd kamer w przeglądarce;
  - mozaika 3×3 dla telewizorów;
  - **Domofon**: furtka, dzwonek i okno dzwonka na telewizorze;
- `kamery-aktualizator`: sam instaluje nowe wersje z GitHuba, nocą i tylko wtedy, gdy wydanie ma podpis właściciela (zobacz [Aktualizacje automatyczne](#aktualizacje-automatyczne)).

Adresy (`ADRES-QNAPA` to adres IP QNAP-a w sieci domowej albo jego nazwa):
- **Panel kamer w przeglądarce:** `http://ADRES-QNAPA:8095`.
- **Telewizory z Androidem:** port `8091`. Aplikacja Domofon w wersji **2.1.0 lub nowszej** sama znajduje serwer w sieci domowej i nie wymaga kodu parowania. Starsze wersje tego nie potrafią.
- **Domofon (hub furtki i dzwonka):** port `8090`.

**Stały adres QNAP-a.** Ustaw na routerze stałą dzierżawę DHCP (rezerwację) dla QNAP-a albo stały adres w QTS (Panel sterowania → Sieć i przełącznik wirtualny). Aplikacja telewizora, która ma adres huba wpisany przy budowaniu (np. Domofon na Samsungu), po zmianie adresu QNAP-a wymaga przebudowania i ponownej instalacji.

## Bezpieczeństwo

- Panel kamer i port telewizorów odpowiadają tylko urządzeniom z sieci domowej (adresy 192.168.x.x, 10.x.x.x, 172.16–31.x.x). Panel nie ma hasła, a przycisk furtki na telewizorze z Androidem działa bez kodu.
- Domofon na porcie 8090 wpuszcza tylko urządzenia z tokenem. Nowe urządzenie musi zostać sparowane i zatwierdzone.
- Sieć domowa jest rozpoznawana po adresie urządzenia. **Nie przekierowuj portów 8095, 8091 ani 8090 z internetu** na routerze i nie wystawiaj ich przez usługi zdalnego dostępu QNAP-a (myQNAPcloud, reverse proxy).
- Strony internetowe otwarte w przeglądarce w domu nie mogą otworzyć furtki ani zmienić ustawień. Usługa odrzuca polecenia wysłane z innej witryny oraz adresy, które nie są lokalne (ochrona przed DNS rebinding).
- Panel otwierasz pod adresem IP, nazwą QNAP-a albo nazwą `.local`. Inną nazwę dopisz w `ALLOWED_HOSTS`.

## Pliki

| Plik | Do czego |
|---|---|
| `docker-compose.yml` | definicja aplikacji (wklejasz w Container Station) |
| `kamery-qnap-VERSION-amd64.tar` | obraz Dockera do importu, tylko gdy QNAP nie ma internetu (zwykle Container Station sam pobiera obraz `ghcr.io/dolegadolegowski/kamery-qnap` z GitHuba) |
| `release.json`, `release.json.sig` | podpisany opis wydania: skrót obrazu i skróty pozostałych plików |

Osobno, **nie jest częścią wydania**: `kamery-dane.tar`, czyli dane poprzedniej instalacji (opcjonalnie). **Poufny.** Zawiera kamery z hasłami, układ mozaiki, połączenie kamer z Domofonem, konfigurację Domofonu (konto Hik-Connect, hasła do domofonu i rejestratora, tokeny), sesję Hik-Connect i sparowane urządzenia. Trzymaj go poza repozytorium i poza folderami wydań.

## Pierwsza instalacja

1. **Obraz:** Container Station pobierze go sam z ghcr.io przy tworzeniu aplikacji (punkt 3), bez logowania. Plik obrazu importujesz tylko wtedy, gdy QNAP nie ma dostępu do internetu:
   1. W Container Station otwórz w menu po lewej **Obrazy** (po angielsku **Images**). Nie wybieraj strony **Kontenery** (**Containers**): jej przycisk **Import** przyjmuje tylko kopie kontenerów i pokazuje błąd „Invalid File Format”.
   2. Kliknij **Importuj** (**Import**) w prawym górnym rogu i wybierz `kamery-qnap-VERSION-amd64.tar` z komputera albo z NAS-a.
   3. Poczekaj kilka minut, aż się zaimportuje. Na liście obrazów pojawi się `ghcr.io/dolegadolegowski/kamery-qnap` z wersjami `VERSION` i `stable`.
   4. Jeśli Container Station otworzy potem okno „Importuj kontener”, kliknij **Anuluj**.
2. **Dane poprzedniej instalacji** (jeśli są):
   1. W File Station, w udziale **Container**, utwórz folder `kamery`, a w nim folder `import`.
   2. Wgraj do `Container/kamery/import` plik `kamery-dane.tar`.
3. **Aplikacja:**
   1. Container Station → **Aplikacje** → **Utwórz**.
   2. Nazwa: `kamery`.
   3. Wklej zawartość `docker-compose.yml` → **Utwórz**.
4. **Sprawdzenie** (po około 30 sekundach):
   - `http://ADRES-QNAPA:8095`: kamery są widoczne;
   - `http://ADRES-QNAPA:8090/healthz`: odpowiedź `{"ok":true,...}`, czyli Domofon działa;
   - panel kamer → **O aplikacji** → karta **Aktualizacje**: aktualizator działa i pokazuje wersję.
5. **Sprzątanie:** po udanym starcie usuń `kamery-dane.tar` z folderu `Container/kamery/import`. Dane są już w kontenerze. Usunięty plik trafia do kosza sieciowego udziału **Container**, więc opróżnij też ten kosz (File Station → **Kosz sieciowy** / Network Recycle Bin). Migawki woluminu, jeśli je robisz, zachowują kopię pliku do czasu ich wygaśnięcia.

## Dołożenie Domofonu (aktualizacja z wersji 0.3.0)

Ta aktualizacja dokłada Domofon do działającej aplikacji `kamery`. Kamery i ich ustawienia zostają bez zmian.

1. **Obraz:** Container Station pobierze nowy obraz sam w punkcie 4. Bez internetu zaimportuj najpierw `kamery-qnap-VERSION-amd64.tar` tak jak w punkcie 1 pierwszej instalacji. W tym czasie wszystko działa jak dotąd.
2. **Poprzedni hub:** jeśli Domofon działał dotąd gdzie indziej, zatrzymaj go, **zanim** skopiujesz jego dane. Dwa huby nie mogą działać jednocześnie, bo korzystają z tego samego konta Hik-Connect. Od tej chwili do końca punktu 4 dzwonek nie uruchamia telewizora.
3. **Dane:** wgraj nowy `kamery-dane.tar` (z plikami Domofonu) do `Container/kamery/import`, zastępując stary plik.
4. **Aplikacja:** Container Station → Aplikacje → `kamery` → **Edytuj**. Zastąp całą treść nowym `docker-compose.yml` i zapisz. Kontener `kamery` uruchomi się od nowa z nowym obrazem, a obok niego wystartuje `kamery-aktualizator`. Domofon zaimportuje swoje dane, a usługa kamer połączy się z nim przez `127.0.0.1:8090`.
5. **Sprawdzenie:**
   - w dzienniku kontenera wpis `qnap: imported` wymienia `domofon/config.json`, `domofon/state/clients.json` i `domofon/state/hikconnect.json`;
   - `http://ADRES-QNAPA:8090/healthz` odpowiada;
   - w panelu kamer (Ustawienia) widać „Połączono z Domofonem”;
   - na telewizorze z Androidem przycisk furtki jest dostępny.
6. **Telewizory z adresem huba wpisanym na stałe** (np. Domofon na Samsungu): przebuduj aplikację z adresem `http://ADRES-QNAPA:8090` i zainstaluj ją ponownie. Do tego czasu jej okno dzwonka pokazuje „brak połączenia z serwerem”.
7. **Sprzątanie:** usuń `kamery-dane.tar` z `Container/kamery/import` i opróżnij kosz sieciowy udziału **Container**.

**Kiedy działa import:** pliki kamer są importowane tylko wtedy, gdy kontener nie ma jeszcze żadnej kamery. Pliki Domofonu są importowane tylko wtedy, gdy kontener nie ma jeszcze konfiguracji Domofonu. Później import niczego nie nadpisuje, więc sesja Hik-Connect i nowe parowania zostają. Jeśli kontener wystartował przed wgraniem pliku, wgraj go i uruchom aplikację ponownie.

**Gdy po imporcie nie widać kamer albo Domofon nie działa:**
- Sprawdź dziennik kontenera (Container Station → kontener `kamery` → **Dziennik**). Godziny w dzienniku są w czasie UTC: zimą dodaj 1 godzinę, latem 2 godziny.
- Wpis `qnap: imported ...` pokazuje, co zostało zaimportowane.
- `qnap: no Domofon hub configuration` oznacza, że w pliku nie było konfiguracji Domofonu albo plik nie został wgrany przed startem.
- Wpis `data_import_unreadable` albo `data_import_failed` oznacza, że kontener nie mógł odczytać pliku. Sprawdź, czy plik nazywa się dokładnie `kamery-dane.tar` i czy wgrał się w całości (wgraj go ponownie).
- `data_import_hub_without_state` oznacza, że w pliku była konfiguracja Domofonu bez jego sesji albo bez sparowanych urządzeń. Domofon zaloguje się wtedy do Hik-Connect od nowa, a usługa kamer poprosi o ponowne parowanie.
- `qnap: kamery-dane.tar is present but nothing was imported` oznacza, że dane już są w kontenerze albo plik jest niekompletny.
- Wpisy Domofonu zaczynają się od daty i poziomu, np. `INFO  Nasłuchuję na http://0.0.0.0:8090`.

**Ponowny import Domofonu** (gdy zaimportował się zły albo niepełny plik): w terminalu kontenera (Container Station → kontener `kamery` → **Wykonaj**) usuń zaimportowane pliki:

```
rm /data/domofon/config.json /data/domofon/state/clients.json /data/domofon/state/hikconnect.json
```

Potem wgraj poprawny `kamery-dane.tar` i uruchom aplikację ponownie.

## Ustawienia w `docker-compose.yml`

- `DOMOFON_HUB_URL`: adres Domofonu dla usługi kamer. Domofon działa w tym samym kontenerze, więc zostaw `http://127.0.0.1:8090`.
- `MOSAIC_FPS`, `MOSAIC_PRESET`, `MOSAIC_THREADS`: płynność mozaiki 3×3 i obciążenie procesora. Starsze procesory NAS-ów są słabe, dlatego domyślnie jest 12 klatek/s i preset `superfast`. Obciążenie sprawdzisz w Container Station (kontener `kamery` → zużycie CPU) albo w Monitorze zasobów QTS.
  - Jeśli QNAP jest za bardzo obciążony: obniż `MOSAIC_FPS` do 10 albo ustaw preset `ultrafast`.
  - Jeśli ma zapas: ustaw `MOSAIC_FPS` 15 i preset `veryfast`.
- `MOSAIC_ALWAYS_ON`: tryb pracy, dopóki nie wybierzesz go w panelu (`true` = FAST, `false` = ECO). Wybór w panelu ma pierwszeństwo: patrz „Tryb ECO i FAST”.
- `ALLOWED_HOSTS`: dodatkowe nazwy, pod którymi otwierasz panel.

Po zmianie ustawień: Container Station → Aplikacje → `kamery` → **Edytuj** → zapisz zmiany. Aplikacja uruchomi się ponownie, a dane zostają.

## Tryb ECO i FAST

Panel → Ustawienia → **Tryb pracy**. Zmiana działa od razu, bez restartu, i zostaje po restarcie i aktualizacji.

- **ECO**: podgląd uruchamia się dopiero, gdy telewizor go potrzebuje. Procesor jest prawie wolny, ale na obraz czeka się kilka sekund dłużej.
- **FAST**: mozaika 3×3 i podgląd domofonu działają cały czas. Obraz pojawia się szybciej, ale procesor stale pracuje.

Pod przełącznikiem widać, czy obie mozaiki działają i ile rdzeni procesora zużywa cała usługa. Jeśli w trybie FAST QNAP jest za bardzo obciążony, wróć do ECO albo obniż `MOSAIC_FPS`.

## Ustawienia Domofonu

Konfiguracja Domofonu leży w woluminie danych, w pliku `/data/domofon/config.json`. Obok, w `/data/domofon/state/`, są sesja Hik-Connect i sparowane urządzenia.

Okno dzwonka na telewizorze pokazuje obraz kamer domofonu. Na QNAP-ie używa ich strumieni pomocniczych (640×352 lub 640×480) w mozaice 1280×720, 10 klatek/s. Ffmpeg działa z niższym priorytetem i mozaika działa tylko przy dzwonku albo podglądzie. Dzięki temu obciążenie słabego procesora jest małe.

Ustawienia zmieniasz poleceniem Domofonu w kontenerze (Container Station → kontener `kamery` → **Wykonaj** / terminal):

```
node /opt/domofon/src/cli.js --help
```

Polecenie zapisuje tylko plik. Zmiana zaczyna działać po ponownym uruchomieniu aplikacji: Container Station → Aplikacje → `kamery` → **Uruchom ponownie**. Dane zostają.

Jeśli zmienisz adres huba (`server.publicUrl`) albo token klienta telewizora, zmień go też w konfiguracji, z której budujesz aplikację telewizora, i przebuduj ją. Inaczej telewizor dostanie stary adres albo token, który hub odrzuci.

## Aktualizacje automatyczne

Kontener `kamery-aktualizator` co 6 godzin (i zaraz po swoim starcie) sprawdza najnowsze wydanie w publicznym repozytorium `github.com/dolegadolegowski/kamery-qnap`. Nie loguje się do GitHuba ani do rejestru obrazów: wydania i obrazy są publiczne, a w repozytorium nie ma żadnych haseł, loginów, kluczy ani tokenów.

**Co instaluje:** tylko wydanie z poprawnym podpisem klucza właściciela (`release.json.sig`). Klucz prywatny jest wyłącznie na komputerze właściciela; obraz zawiera tylko klucz publiczny. Obraz buduje i wysyła do ghcr.io komputer właściciela, a nie GitHub; podpisany `release.json` wskazuje dokładny skrót (digest) tego obrazu, więc aktualizator pobiera dokładnie ten obraz, który został podpisany, i sprawdza jego etykiety (wersja, commit, źródło). Wersji starszej od działającej nie instaluje.

**Granice tej ochrony:**
- Ktoś, kto przejmie konto GitHub, nie podsunie aktualizatorowi niepodpisanego programu. Może jednak wstrzymać aktualizacje albo wskazać starsze, ale podpisane wydanie (nowsze od działającego).
- Podpis sprawdza tylko aktualizator. **Pierwsza instalacja** i ponowne utworzenie aplikacji z YAML pobierają obraz `:stable` z ghcr.io bez sprawdzania podpisu, a **import pliku obrazu** (aktualizacja ręczna) też go nie sprawdza. Pliki pobrane z wydania możesz sprawdzić na komputerze z kopią repozytorium: `make qnap-verify DIR=folder-z-plikami KEY=identyfikator`. Polecenie sprawdza podpis i skróty plików. Identyfikator klucza weź z panelu działającej aplikacji (O aplikacji → Aktualizacje, „Klucz podpisu wydań”), a nie z repozytorium. Takie sprawdzenie jest tyle warte, co kopia repozytorium, z której je uruchamiasz: kopia pobrana z przejętego konta mogłaby mieć podmieniony także sam skrypt sprawdzający. Uruchamiaj je więc z kopii, którą masz od dawna, albo z commitu sprawdzonego wcześniej. Po wymianie klucza podpisu taka kopia nie zna nowego klucza: dodaj wtedy `PUBKEY=plik.pub`, czyli plik klucza z `platform/qnap/release-keys/` nowego wydania. Skrypt sprawdza, że identyfikator tego klucza jest taki sam jak `KEY` z panelu. Przygotowanie (raz, w kopii repozytorium; potrzebny Python 3.9 lub nowszy): `python3 -m venv .venv && .venv/bin/pip install cryptography`.

**Kiedy:** aktualizator dowiaduje się o nowym wydaniu przy sprawdzeniu: co 6 godzin i zawsze na początku okna instalacji. Nowa wersja instaluje się w oknie **03:00–05:00**. Tuż przed instalacją aktualizator sprawdza na GitHubie, czy wydanie nadal jest najnowsze: wycofanego wydania nie instaluje, a bez połączenia z GitHubem czeka. Przy wymianie kontenera `kamery` przez około minutę nie działają panel, telewizory ani dzwonek.

**Jak:**
1. Pobiera obraz, zanim cokolwiek zatrzyma, i sprawdza, czy to podpisana wersja.
2. Robi kopię danych (kamery, układ mozaiki, Domofon) w woluminie danych, w `/data/.aktualizacje/kopie`. Zostają 3 ostatnie kopie.
3. Zatrzymuje kontener `kamery` i tworzy go od nowa z nowym obrazem, z tymi samymi ustawieniami.
4. Czeka, aż nowa wersja zgłosi się jako zdrowa i taka zostanie przez półtorej minuty.
5. Jeśli nowa wersja nie wystartuje poprawnie, usuwa ją, przywraca dane z kopii i uruchamia poprzednią wersję. Tej wersji nie próbuje już instalować i czeka na następne wydanie. Jeśli Docker nie pozwala czegoś dokończyć, aktualizator ponawia cofanie po 1, 2, 4… (najwyżej co 15) minutach i do tego czasu nie uruchamia poprzedniej wersji na danych, których jeszcze nie przywrócił. Gdy przywrócenie kopii nie uda się 3 razy, uruchamia poprzednią wersję bez niego i podaje w panelu nazwę pliku kopii (patrz „Przywracanie kopii danych ręcznie”).
6. Na końcu wymienia samego siebie. Nowy aktualizator musi najpierw poprawnie wystartować; jeśli nie wystartuje, zostaje stary. Aktualizator uruchamia tylko obraz, który sam pobrał i sprawdził.

Przerwę w połowie, np. przez restart QNAP-a, aktualizator po ponownym starcie dokańcza albo cofa, i uruchamia z powrotem zatrzymaną poprzednią wersję. Nieoczekiwany błąd samego aktualizatora nie cofa dobrej wersji: aktualizator sprawdza wtedy w Dockerze, co faktycznie działa, i dopiero na tej podstawie dokańcza albo cofa.

Jeśli kontenera poprzedniej wersji (`kamery-przed-aktualizacja`) w międzyczasie ktoś usunął, aktualizator niczego nie rusza. Wersję, która nie działała, oznacza jako odrzuconą, przestawia `stable` na poprzedni obraz i pokazuje w panelu ostrzeżenie (zostaje ono, dopóki ta wersja działa). Aby wrócić do poprzedniej wersji: Container Station → Aplikacje → `kamery` → **Edytuj** → zapisz, a potem w razie potrzeby przywróć kopię danych ręcznie.

Kontener o nazwie `kamery-przed-aktualizacja`, którego aktualizator nie utworzył, blokuje następną instalację: panel pokazuje wtedy, że tę nazwę zajmuje obcy kontener. Usuń go w Container Station.

Jeśli repozytorium na GitHubie nie istnieje albo nie jest publiczne, panel pokazuje błąd „repozytorium … nie istnieje albo nie jest publiczne”, a nie „aktualna”.

Gdy pobranie obrazu albo kopia się nie uda (brak internetu, GitHub niedostępny, mało miejsca na dysku), nic nie jest zatrzymywane, a aktualizator próbuje ponownie co godzinę w oknie instalacji, bez limitu. Tylko wydanie, które po uruchomieniu nie działało (albo trzy razy nie dało się go uruchomić), jest odrzucane na stałe.

**Ponowna próba odrzuconej wersji:** Container Station → kontener `kamery-aktualizator` → **Wykonaj** → `rm /state/state.json`, potem uruchom ponownie sam kontener `kamery-aktualizator`.

**Stan:** panel kamer → **O aplikacji** → **Aktualizacje** (działająca i najnowsza wersja, ostatnie sprawdzenie). Szczegóły: Container Station → kontener `kamery-aktualizator` → **Dziennik**.

**Ustawienia** (w `docker-compose.yml`, w części `kamery-aktualizator`):
- `AUTO_UPDATE`: `"true"` instaluje sam; `"false"` tylko sprawdza i pokazuje w panelu dostępną wersję.
- `UPDATE_WINDOW`: godziny instalacji, np. `"03:00-05:00"`. Wartość `"zawsze"` instaluje od razu.
- `UPDATE_CHECK_HOURS`: co ile godzin sprawdzać (od 1 do 168).

**Instalacja nowej wersji od razu:** ustaw `UPDATE_WINDOW: "zawsze"` i zapisz aplikację (Container Station → Aplikacje → `kamery` → **Edytuj**). Aktualizator sprawdzi wydanie przy starcie i zainstaluje je w ciągu kilku minut. Jeśli w ostatniej godzinie była nieudana próba, poczeka, aż minie godzina od niej. Potem przywróć okno nocne.

**Dlaczego aktualizator ma dostęp do Dockera:** musi zatrzymać i utworzyć kontener `kamery` od nowa, więc ma dostęp do gniazda Dockera QNAP-a. To odpowiednik uprawnień administratora NAS-a. Dlatego kontener aktualizatora nie ma żadnych portów, nie przyjmuje połączeń z sieci i instaluje tylko podpisane wydania. Jego kontener pomocniczy, który robi kopię danych, działa bez sieci i jako zwykły użytkownik.

**Czego aktualizator nie aktualizuje:** aplikacji na telewizorach. Te instaluje się osobno.

### Przywracanie kopii danych ręcznie

Kopie leżą w woluminie danych, w `/data/.aktualizacje/kopie` (nazwę pliku podaje panel). Przywrócenie zastępuje dane kopią, a obecne odkłada obok, do `/data/.aktualizacje/odrzucone-DATA`. Potrzebny jest dostęp SSH do QNAP-a (Panel sterowania → Telnet / SSH):

1. Container Station → kontener `kamery` → **Zatrzymaj**.
2. W sesji SSH na QNAP-ie:

   ```
   docker run --rm --network none --user 10001:10001 -v kamery_kamery-dane:/data ghcr.io/dolegadolegowski/kamery-qnap:stable python -m backend.app.updater restore /data/.aktualizacje/kopie/NAZWA-PLIKU
   ```

3. Container Station → kontener `kamery` → **Uruchom**.

## Aktualizacja ręczna

Gdy QNAP nie ma internetu albo aktualizacje automatyczne są wyłączone:
1. Pobierz z wydania na GitHubie (`github.com/dolegadolegowski/kamery-qnap/releases`) plik `kamery-qnap-NOWA-WERSJA-amd64.tar` i zaimportuj go tak jak przy instalacji. Jeśli chcesz go najpierw sprawdzić (`make qnap-verify DIR=... KEY=...`, opis wyżej), pobierz do jednego folderu wszystkie pliki wydania pod ich dokładnymi nazwami: obraz `.tar`, `docker-compose.yml`, `INSTRUKCJA.md`, `release.json` i `release.json.sig`. Obraz dostanie wersję i nazwę `stable`.
2. Container Station → Aplikacje → `kamery` → **Edytuj** → zapisz (bez zmian albo z nowym `docker-compose.yml`, jeśli wydanie go ma). Container Station utworzy wtedy oba kontenery od nowa z nowym obrazem. Samo **Uruchom ponownie** nie wystarczy: kontenery wystartowałyby ze starym obrazem.
3. Kamery, układ mozaiki i cały Domofon zostają w woluminie danych aplikacji. Container Station nazywa go zwykle `kamery_kamery-dane`.

**Nie usuwaj aplikacji razem z woluminami**, bo usuniesz wtedy dane, w tym sesję Hik-Connect i kopie zapasowe. Gdyby się to zdarzyło, wgraj ponownie `kamery-dane.tar` do folderu `Container/kamery/import` i uruchom aplikację. Wolumin `kamery_kamery-aktualizacje` trzyma tylko stan aktualizatora, więc jego utrata niczego nie psuje.

## Zatrzymanie i uruchamianie

- Kontener uruchamia się sam po restarcie QNAP-a i po awarii (`restart: unless-stopped`). Domofon w kontenerze jest pilnowany osobno: po awarii startuje ponownie sam, a usługa kamer działa przy tym dalej. Jeśli Domofon nie może wystartować (np. port 8090 jest zajęty), Container Station pokazuje kontener jako „unhealthy”.
- Jeśli zatrzymasz kontener ręcznie w Container Station, zostaje zatrzymany do czasu, aż uruchomisz go tam ponownie. Do tego czasu:
  - telewizory z Androidem pokazują „Nie znaleziono serwera kamer”;
  - dzwonek nie uruchamia telewizora;
  - furtki nie da się otworzyć z telewizora.

## Porty

Kontener `kamery` działa w sieci hosta i zajmuje na QNAP-ie (`kamery-aktualizator` nie ma żadnych portów):
- `8095`: panel kamer;
- `8091`: telewizory z Androidem;
- `8090`: Domofon (telewizory z aplikacją dzwonka, parowanie urządzeń).

Serwer wideo (MediaMTX) słucha wyłącznie lokalnie, na `127.0.0.1` (porty 18554, 18888 i 19997). Jego API wymaga hasła, które kontener losuje przy każdym starcie.

## Wydawanie nowych wersji

Dla właściciela repozytorium: [QNAP-RELEASE.md](QNAP-RELEASE.md).
