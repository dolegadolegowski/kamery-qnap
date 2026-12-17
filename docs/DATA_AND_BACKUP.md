# Dane i backup

## Co jest trwale

Nazwany wolumen `camera-data` przechowuje `cameras.enc.json` oraz pliki pomocnicze aplikacji. Rekord zawiera konfiguracje RTSP i dane logowania zaszyfrowane kluczem z `MASTER_KEY_FILE`; w managed klucz znajduje sie w `/data/master.key` z prawami 0600. MediaMTX nie jest zrodlem prawdy: jego sciezki sa odtwarzane z magazynu przy starcie.

W standalone pliki z `.secrets/` nie sa czescia wolumenu i klucz master trzeba backupowac oddzielnie. W managed snapshot wolumenu zawiera zarowno ciphertext, jak i klucz, dlatego caly snapshot jest materialem poufnym i wymaga szyfrowania oraz scislej kontroli dostepu. Krotkotrwale poswiadczenie Portalu nie jest czescia wolumenu.

## Backup aplikacji

1. Wstrzymaj zmiany konfiguracji kamer albo zatrzymaj kontener `app`.
2. Wykonaj snapshot wolumenu `camera-data` mechanizmem platformy/hosta.
3. W standalone zachowaj odpowiadajacy `master_key` w bezpiecznym secret managerze; w managed potwierdz, ze snapshot zawiera `/data/master.key`.
4. Zapisz wersje aplikacji i checksum snapshotu.
5. Przetestuj odtworzenie w izolowanej sieci bez dostepu do produkcyjnych kamer.

Backup jest poufny mimo szyfrowania: ujawnia metadane i moze zostac odszyfrowany wraz z kluczem. Stosuj retencje, szyfrowanie transportu i kontrolowane usuwanie.

## Backup konfiguracyjny rejestratora

`BOOTSTRAP_BACKUP_FILE` oznacza zewnetrzny eksport Dahua/Imou, a nie backup danych tej aplikacji. Parser ogranicza rozmiar, liczbe wpisow i zlozonosc; import uruchamia sie tylko przy pustym magazynie. W standalone `BOOTSTRAP_BACKUP_FILE_HOST` wskazuje plik montowany read-only przez mechanizm sekretow Compose. Katalog `data/import/` jest wykluczony z Git, Docker build, SBOM oraz `.mspkg`.

Po udanym imporcie:

1. sprawdz liczbe kanalow, hosty i podglad;
2. usun z hosta kopie w `data/import/` w sposob zgodny z polityka danych;
3. przywroc `BOOTSTRAP_BACKUP_FILE_HOST=./data/import/.empty.backup`;
4. zachowaj oryginal tylko w zatwierdzonym magazynie sekretow/backupow.

Import nie nadpisuje istniejacego store przy starcie. Ponowny, swiadomy import przez UI wymaga uprawnienia manage i jawnej polityki zastapienia/duplikatow.

## Odtwarzanie

Odtworz wolumen i ten sam klucz master przed uruchomieniem kontenera. Uzyj tej samej albo zgodnej wersji aplikacji, sprawdz `/platform/health/ready`, nastepnie odczyt listy kamer i pojedynczy HLS. Brak klucza, zly klucz lub uszkodzony ciphertext powinny zakonczyc sie kontrolowanym bledem bez nadpisania pliku.
