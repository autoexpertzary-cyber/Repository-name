# Auto Expert Żary — formularz wyceny

Formularz zgłoszeniowy dla rzeczoznawcy Michała Krupki. Strona statyczna i funkcja Netlify wysyłają zgłoszenie na `autoexpert.zary@gmail.com` jako zwykły e-mail z załącznikami (JPG/PNG/PDF), bez linków do plików.

Adres docelowy: `https://wycena.rzeczoznawcakrupka.pl`

## Czego nie ma w repozytorium

Hasło aplikacji Gmail zostaje tylko w panelu Netlify. Plik `.env.example` pokazuje nazwy zmiennych.

## Zmienne środowiskowe

W Netlify: **Site configuration → Environment variables**

| Zmienna | Wartość |
| --- | --- |
| `GMAIL_USER` | `autoexpert.zary@gmail.com` |
| `GMAIL_APP_PASSWORD` | 16-znakowe hasło aplikacji Google |
| `MAIL_TO` | `autoexpert.zary@gmail.com` |

`MAIL_FROM` zostaw puste. Gmail odrzuci wiadomość, jeśli nadawca nie jest tym kontem albo wcześniej dodanym aliasem.

Hasło aplikacji (to nie jest hasło do skrzynki):

1. Konto Google → Bezpieczeństwo → włącz weryfikację dwuetapową.
2. Wyszukaj „Hasła do aplikacji” i utwórz hasło dla poczty.
3. Wklej je w Netlify jako `GMAIL_APP_PASSWORD` i zrób ponowny deploy.

Po pierwszym zgłoszeniu dodaj w Gmailu filtr: temat zawiera `Nowa wycena`, akcja „Nigdy nie wysyłaj do spamu”. Nadawcą jest własne konto Gmail, więc SPF i DKIM podpisuje Google. Pole Odpowiedz-do ustawiane jest na e-mail klienta, gdy go poda.

## Domena

1. W Netlify: **Domain management → Add domain** → `wycena.rzeczoznawcakrupka.pl`.
2. U rejestratora domeny rekord CNAME: nazwa `wycena`, wartość `twoja-nazwa.netlify.app`.
3. Poczekaj na certyfikat HTTPS.
4. Udostępnij na Facebooku dopiero ten adres. Podgląd odświeża się w [debuggerze udostępnień](https://developers.facebook.com/tools/debug/).

## Deploy

Połącz repozytorium z Netlify. Katalog publikacji i funkcje są w `netlify.toml` (`public` oraz `netlify/functions`). Build command zostaw puste — Netlify i tak zainstaluje zależności funkcji.

Endpoint: `/.netlify/functions/send-valuation`.

## Limity

Do 8 plików i około 6 MB łącznie. Netlify odcina większe żądanie, zanim funkcja je zobaczy. Zdjęcia są zmniejszane w przeglądarce do szerokości 1600 px, JPEG 0,8.

