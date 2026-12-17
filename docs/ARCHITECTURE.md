# Architektura

## Kontekst

Usluga agreguje lokalne strumienie RTSP kamer Imou/Dahua i udostepnia je jako HLS pod tym samym originem co interfejs. Rozwiazanie nie wymaga chmury producenta ani ujawniania danych RTSP klientowi. Obsluguje standalone oraz managed tym samym artefaktem.

## Komponenty i przeplyw

1. React pobiera liste bezpiecznych metadanych kamer z FastAPI.
2. FastAPI odczytuje zaszyfrowane rekordy z `/data/cameras.enc.json` i nigdy nie zwraca hasla.
3. FastAPI konfiguruje sciezke RTSP przez prywatne API MediaMTX.
4. MediaMTX utrzymuje strumien RTSP z dozwolonego adresu kamery lub kanalu NVR i stale przygotowuje HLS, eliminujac handshake z pierwszego otwarcia widoku.
5. FastAPI przekazuje playlisty i segmenty przez `/streams/...`, zachowujac `BASE_PATH` i ten sam origin.
6. Hls.js obsluguje MSE w przegladarkach Chromium/Firefox, a Safari korzysta z natywnego HLS; frontend uruchamia wszystkie widoczne kafle natychmiast po pobraniu listy kamer.

API MediaMTX 9997, jego HLS 8888 i RTSP 8554 sa tylko w sieci Compose. Jedynym wejsciem standalone jest port aplikacji 8080. W managed nawet ten port jest jedynie `expose`, a routing dodaje Portal.

## Dane i wspolbieznosc

Rekordy kamer sa mala kolekcja zapisywana atomowo jako zaszyfrowany JSON. Nie ma uzasadnienia dla PostgreSQL. Pojedynczy worker Uvicorn utrzymuje blokade zapisu, cache stanow i monitor dostepnosci. Operacje sieciowe sa asynchroniczne i ograniczone timeoutem; nie ma dlugich zadan CPU ani nieograniczonej kolejki.

## Granice zaufania

- Przegladarka jest niezaufana: dostaje ID, nazwe, host i status, ale nie haslo ani RTSP URL.
- Adres kamery jest niezaufanym wejsciem: rozpoznany IP musi nalezec do allowlisty CIDR, chyba ze administrator jawnie wlaczy publiczne hosty.
- MediaMTX jest prywatna brama wykonawcza. Jego API nie moze byc routowane na hosta.
- Portal jest zaufany dopiero po weryfikacji `origin` wiadomosci i JWT po stronie backendu.
- Wolumen zawiera dane poufne; poufnosc zapewnia klucz z osobnego sekretu, a odtwarzalnosc — backup obu elementow przechowywanych osobno.

## Niezawodnosc

Liveness oznacza dzialajacy proces HTTP. Readiness wymaga dostepnego magazynu i MediaMTX, ale nie wymaga, aby kazda kamera byla online. Niedostepnosc pojedynczej kamery nie zatrzymuje aplikacji; status jest widoczny w UI i moze wywolac ograniczone powiadomienie platformowe.

## Założenia

- Kamery sa osiagalne z hosta Docker po LAN/VPN.
- Do podgladu na iPhone preferowany jest H.264; transkodowanie nie jest wykonywane i nie wymaga GPU.
- Dostep bez logowania dotyczy standalone w zaufanej sieci. Managed zawsze egzekwuje token Portalu.
- Ustawienia globalne managed sa w Portalu; kamery pozostaja danymi domenowymi edytowanymi w aplikacji.

Decyzje i odrzucone warianty opisuje [ADR-0001](adr/0001-single-app-mediamtx.md).
