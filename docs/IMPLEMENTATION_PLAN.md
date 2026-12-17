# Plan implementacji 0.1.0

1. Pion podstawowy: zaszyfrowany store kamer, CRUD, MediaMTX, proxy HLS i responsywna siatka.
2. Import: bezpieczny parser backupu, import jednorazowy i formularz rejestratora.
3. Platforma: BASE_PATH, iframe/postMessage, JWT, uprawnienia, powiadomienia i endpointy `/platform/*`.
4. Hardening: allowlista sieci, redakcja logow, non-root/read-only Compose, pliki sekretow.
5. Wydanie: testy, spojna wersja, SBOM, checksumy, `.mspkg`, podpis i conformance.

Przed oznaczeniem wydania nalezy zarejestrowac wyniki faktycznie wykonanych testow i — gdy kontrakt stanie sie dostepny — oficjalnej walidacji Portalu. Brak kontraktu nie moze byc ukrywany jako sukces certyfikacji.
