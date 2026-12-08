package com.nextype.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateCheckerTest {
    @Test
    fun `only a strictly newer well formed version counts as an update`() {
        assertTrue(UpdateChecker.isNewerVersion("2.0.2", "2.0.1"))
        assertTrue(UpdateChecker.isNewerVersion("2.1.0", "2.0.9"))
        assertTrue(UpdateChecker.isNewerVersion("2.0.10", "2.0.9"))
        assertTrue(UpdateChecker.isNewerVersion("3.0.0", "2.9.9"))
        assertFalse(UpdateChecker.isNewerVersion("2.0.1", "2.0.1"))
        assertFalse(UpdateChecker.isNewerVersion("2.0.0", "2.0.1"))
        assertFalse(UpdateChecker.isNewerVersion("", "2.0.1"))
        assertFalse(UpdateChecker.isNewerVersion("2.0", "2.0.1"))
        assertFalse(UpdateChecker.isNewerVersion("2.0.2-beta", "2.0.1"))
        assertFalse(UpdateChecker.isNewerVersion("2.0.2.1", "2.0.1"))
        assertFalse(UpdateChecker.isNewerVersion("latest", "2.0.1"))
    }
}
