package ai.besiege.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingTest {
    @Test
    fun readsTheDesktopLink() {
        assertEquals(
            PairingLink("http://100.64.0.1:4570", "abc"),
            parsePairingLink("besiege://pair?url=http%3A%2F%2F100.64.0.1%3A4570&code=abc\n"),
        )
    }

    @Test
    fun rejectsOtherLinks() {
        assertNull(parsePairingLink("https://example.com/?url=http%3A%2F%2F100.64.0.1&code=abc"))
        assertNull(parsePairingLink("besiege://pair?url=http%3A%2F%2F100.64.0.1%3A4570"))
        assertNull(parsePairingLink("besiege://pair?url=http%3A%2F%2Fevil.example&code=abc"))
        assertNull(parsePairingLink("not a link"))
    }

    @Test
    fun onlyTailnetAddressesAreTrusted() {
        assertTrue(isTailnetUrl("http://100.127.255.254:4570"))
        assertTrue(isTailnetUrl("https://box.tail1234.ts.net"))
        assertTrue(isTailnetUrl("http://[fd7a:115c:a1e0::1]:4570"))
        assertFalse(isTailnetUrl("http://100.128.0.1:4570"))
        assertFalse(isTailnetUrl("http://192.168.1.2:4570"))
        assertFalse(isTailnetUrl("http://ts.net.evil.example"))
        assertFalse(isTailnetUrl("http://100.64.0.1@evil.example"))
        assertFalse(isTailnetUrl("http://100.64.0.1.evil.example"))
    }

    @Test
    fun ordersSessionsByWhoNeedsYou() {
        fun session(id: Int, activity: String, at: String) =
            Session(id = id, campaignName = "c", hostId = "h", activity = activity, createdAt = at)
        val sorted = listOf(
            session(1, "idle", "2026-01-03"),
            session(2, "something-new", "2026-01-04"),
            session(3, "waiting", "2026-01-01"),
            session(4, "waiting", "2026-01-02"),
        ).sortedByUrgency()
        assertEquals(listOf(4, 3, 1, 2), sorted.map { it.id })
    }
}
