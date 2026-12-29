# Customer accessibility acceptance

Run the Chromium suite from a fresh Node.js 24 checkout. It uses a local SyncSlot server and temporary test data.

    npm ci
    npx playwright install --only-shell chromium
    npm run test:browser

The browser suite checks keyboard focus, status text and a cancellation result in Chromium’s accessibility tree. It also runs axe against WCAG-tagged rules for booking availability, a selected time, sign-in, registration, booking history, a cancellation dialog, and the recovery request, password and error states. [Playwright accessibility testing](https://playwright.dev/docs/accessibility-testing)

## Manual screen-reader pass

Use a screen reader and browser combination available on the release test workstation. Record the browser, screen reader and versions, test results, and any announcement or focus differences. This pass remains pending.

1. Open the booking page and use the skip link. Change the room or day and check that the availability summary is announced. Choose a time and verify that focus and the selected room and time are available at the name field.
2. Submit the booking and check that the confirmation and reference can be read. Repeat with a stale slot in another local session and check that the conflict is announced and another available time can be reached.
3. Repeat the conflict with availability temporarily offline. Check that the taken time is unavailable, the conflict is announced, and the next available time can receive focus. Check that **Reload availability** can be found and used by keyboard.
4. Open booking history, choose Cancel booking, and check that the dialog announces the room, time and reference. Use Escape and Keep booking to return focus to the same button. Confirm cancellation and check that the booking still exposes its original reference and updated status.
5. Use the development outbox to open a password reset link. Tab through both password fields and submit a mismatch. Check that focus returns to the confirmation field and the error is announced. Correct it and check that the result and Back to sign in link can be reached. [Local email setup](deployment.md#test-email-verification-locally)
6. Use **Show bookings** in My bookings to change views and check the result or empty-state announcement. With more than 20 bookings, activate **Load more bookings** and read the first newly added result. Cancel an upcoming entry from **Current and upcoming** and check that focus returns to **Booking history** and the same reference is available under **Cancelled**.
7. Interrupt a booking response, reload the same tab, and find **Retry booking** using the keyboard. Confirm that the pending time can be read and the retry moves focus to the confirmation. Verify that **Forget retry** describes what happens to the saved request.

The automated results cover the checked rules and interactions. Record speech and browse-mode results separately during the manual pass. [W3C evaluation tools guidance](https://www.w3.org/WAI/test-evaluate/tools/selecting/)
