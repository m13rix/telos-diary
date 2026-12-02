package com.telos.localoplog.it;

import com.telos.localoplog.core.OtpCode;

/** Pure-JVM checks for the notification code parser. Run without Android or a server. */
public final class OtpCodeCheck {
    private static int checks;

    public static void main(String[] args) {
        is("Госуслуги: код подтверждения 123456. Никому не сообщайте.", "123456");
        is("Код для входа: 123 456", "123456");
        is("Your Gosuslugi verification code is 654321", "654321");
        is("MAX · Госуслуги: код 111222", "111222");
        is("Подтверждение входа. 123456", "123456");
        is("Код подтверждения: 1234. Карта 1234 5678 9012 3456", "1234");
        is("SMS code 123456 from 8 800 555 35 35", "123456");
        is("Код 123-456", "123456");
        is("Код подтверждения: 12345, номер заявки 987654", "12345");
        is("Код 2026", "2026");
        is("Код: 0000", "0000");

        none("Ваш номер +7 999 123-45-67");
        none("Встреча 12.03.2026 в 15:30");
        none("Оплата 1234 ₽");
        none("Заказ 1234 5678 9012 3456");
        none("Код 123456789");
        none("Код 123-456-789");
        none("Госуслуги 1234 5678 9012 3456");
        none("Скидка 20% на заказ 123456");

        // A bare number is accepted only from the Gosuslugi app itself.
        is("123456", 0, true, "123456");
        none(false, "123456");

        // The page's field length filters out a different candidate.
        is("Код 123456, заявка 4321", 6, false, "123456");
        none("Код 123456", 4, false);
        is("Код 123456, заявка 4321", 4, false, "4321");

        System.out.println("OtpCodeCheck: " + checks + " assertions, 0 failures");
    }

    private static void is(String text, String expected) { is(text, 0, false, expected); }
    private static void is(String text, int length, boolean trusted, String expected) {
        String actual = OtpCode.extract(trusted, length, text);
        checks++;
        if (!expected.equals(actual)) {
            throw new AssertionError("expected " + expected + " in: " + text + " but got " + actual);
        }
    }
    private static void none(String text) { none(false, text); }
    private static void none(boolean trusted, String text) { none(text, 0, trusted); }
    private static void none(String text, int length, boolean trusted) {
        String actual = OtpCode.extract(trusted, length, text);
        checks++;
        if (actual != null) throw new AssertionError("expected no code in: " + text + " but got " + actual);
    }
}
