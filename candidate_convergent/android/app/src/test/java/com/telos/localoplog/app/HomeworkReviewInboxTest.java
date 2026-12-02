package com.telos.localoplog.app;

import com.telos.localoplog.core.Json;
import org.junit.Test;

import java.io.IOException;
import java.util.Arrays;
import java.util.Collections;
import java.util.Locale;

import static org.junit.Assert.*;

public class HomeworkReviewInboxTest {
    @Test public void showsLocalizedCopyAndUsesFallbackForMissingTranslation() {
        HomeworkReviewInbox.Item item = new HomeworkReviewInbox.Item(Json.map(
                "id", "hwm_a", "subject", "Math", "date", "2026-12-03", "title", Json.map("en", "Check homework", "ru", "Проверьте задание"),
                "body", Json.map("en", "Chapter 2"), "deadline", "2026-12-04"));
        assertEquals("Check homework", item.title(false, "fallback"));
        assertEquals("Проверьте задание", item.title(true, "fallback"));
        assertEquals("Chapter 2", item.body(true, "fallback"));
        assertEquals("Math · 2026-12-03", item.context());
        assertEquals("2026-12-04", item.deadline(Locale.ENGLISH));
        assertTrue(item.canAgree); // servers without this optional flag follow the basic contract
    }

    @Test public void answeredItemsAndUnconfirmableProposalsAreRecognized() {
        HomeworkReviewInbox.Item item = new HomeworkReviewInbox.Item(Json.map(
                "id", "hwm_a", "status", "answered", "canAgree", false, "optionText", "pp. 12–14"));
        assertTrue(item.answered());
        assertFalse(item.canAgree);
        assertEquals("pp. 12–14", item.optionText);
    }

    @Test public void disagreementNeedsNonblankReasonWithinLimit() {
        assertNull(HomeworkReviewInbox.argument(" \r\n\t\u00a0\u200b"));
        assertNull(HomeworkReviewInbox.argument(String.join("", Collections.nCopies(401, "x"))));
        assertEquals("Read pp. 12–14", HomeworkReviewInbox.argument("  Read pp. 12–14  "));
    }

    @Test public void deduplicatesInboxRows() throws IOException {
        assertEquals(1, HomeworkReviewInbox.items(Arrays.asList(Json.map("id", 17), Json.map("id", "17"))).size());
    }

    @Test(expected = IOException.class) public void missingIdIsNotAnEmptyInbox() throws IOException {
        HomeworkReviewInbox.items(Collections.singletonList(Json.map("title", "title only")));
    }
}
