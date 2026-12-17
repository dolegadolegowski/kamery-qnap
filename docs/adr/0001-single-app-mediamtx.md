# ADR-0001: FastAPI jako brama dla MediaMTX

- Status: zaakceptowana
- Data: 2026-08-15
- Wersja: 0.1.0

## Kontekst

Przegladarka na macOS i iPhone nie powinna otrzymywac RTSP URL ani danych logowania. Usluga ma dzialac pod dowolnym `BASE_PATH`, w iframe i bez publikowania dodatkowych portow w trybie managed.

## Decyzja

Jeden proces FastAPI serwuje API i statyczny build Reacta na porcie 8080. Osobny MediaMTX 1.20.0 pobiera RTSP i wytwarza HLS, ale pozostaje prywatny. FastAPI steruje jego API i proxy'uje HLS pod wlasnym originem. Dane kamer sa szyfrowanym, atomowym plikiem w dedykowanym wolumenie. Uvicorn ma jeden worker.

## Konsekwencje

Rozwiazanie zachowuje jeden publiczny origin, nie wymaga CORS ani portow MediaMTX i dobrze dziala z routingiem Portalu. Proxy zwieksza transfer przez proces aplikacji, a jeden worker ogranicza skalowanie pionowe. Przy przyszlej potrzebie wielu instancji nalezy przeniesc stan do wspoldzielonego magazynu i skoordynowac wlasciciela sciezek MediaMTX.

## Odrzucone warianty

- Bezposredni HLS na porcie 8888: psuje same-origin/TLS/BASE_PATH i ujawnia dodatkowy port.
- Osadzenie RTSP w przegladarce: brak natywnej obslugi oraz wyciek credentials.
- PostgreSQL i kolejka: nieproporcjonalne dla malego, lokalnego zbioru bez dlugich zadan.
- Transkodowanie wszystkich kamer: wysoki koszt CPU/GPU; najpierw wybieramy podstrumien H.264 rejestratora.
