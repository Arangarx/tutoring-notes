import type { Metadata } from "next";
import Link from "next/link";

import { LegalDocumentShell } from "@/components/LegalDocumentShell";
import { Separator } from "@/components/ui/separator";
import { productionCanonicalMetadata } from "@/lib/seo/canonical-host";

/**
 * Privacy policy — Tutoring Notes (product subordinate facade).
 *
 * SYNCED FROM https://www.mortensenapps.com/privacy as of 2026-09-10.
 * Product-specific retention + inventory copy updated 2026-07-09 (SEC-POLICY-TRUTH interim).
 * Google Calendar connect section added 2026-08-14 (honest stub — no sync claim).
 * Umbrella Calendar + Limited Use sync 2026-09-10 (OAuth review).
 * SMS 2FA (Twilio) product-specific disclosure 2026-09-11.
 * Calendar ICS feed + Google write honesty (product-specific) 2026-09-16.
 * Calendar title first + last initial (product-specific) 2026-10-06.
 * Live session server-held encryption key (product-specific) 2026-10-06.
 * Mynk SMS 2FA opt-in / no marketing share (product-specific) 2026-09-21.
 * Org honesty copy (product-specific; umbrella SYNCED FROM unchanged) 2026-10-12.
 * Consent-switch honesty (product-specific; umbrella SYNCED FROM unchanged) 2026-11-17.
 * In-session switch visibility (product-specific; umbrella SYNCED FROM unchanged) 2026-11-17.
 * In-session visibility limited to audio, whiteboard, and notes (product-specific; umbrella SYNCED FROM unchanged) 2026-11-18.
 * Removed the false "not retained indefinitely" sentence (product-specific; umbrella SYNCED FROM unchanged) 2026-12-16.
 * Session history is kept until the tutor deletes it or you ask us to (product-specific; umbrella SYNCED FROM unchanged) 2026-12-18.
 * After a tutor deletes a session or student, a consent-choice record remains (product-specific; umbrella SYNCED FROM unchanged) 2026-12-19.
 *
 * The Mortensen Apps umbrella policy at www.mortensenapps.com/privacy is
 * the CANONICAL legal source and the URL registered in the shared
 * "Mortensen Apps" OAuth consent screen Tutoring Notes uses (confirmed
 * from Google Cloud Console 2026-05-17). Verification history lives in
 * the mortensenapps.com site repo. This file is a local subordinate
 * facade that embeds the umbrella's sections (no-sale of Google user
 * data, sharing/disclosure categories, Children, Changes, Limited Use
 * language) verbatim and layers product-specific sections on top —
 * Tutoring Notes data inventory, OpenAI / Whisper, Vercel Blob audio,
 * share-link consent for minors. The in-UI preamble paragraph on this
 * page explicitly tells readers the umbrella governs. This URL is NOT
 * registered with Google as a policy URL for the OAuth client.
 *
 * MAINTENANCE: when www.mortensenapps.com/privacy changes, update the
 * embedded sections here verbatim from the upstream + bump the "Last
 * updated" date + bump the SYNCED FROM date above. See
 * docs/LEGAL-SYNC.md for the sync protocol and the per-section
 * umbrella-vs-product classification table.
 */

export const metadata: Metadata = {
  title: "Privacy Policy — Tutoring Notes",
  description: "How Tutoring Notes collects, uses, and protects your data.",
  ...productionCanonicalMetadata("/privacy"),
};

export default function PrivacyPage() {
  return (
    <LegalDocumentShell title="Privacy Policy" lastUpdated="December 19, 2026">
        <p className="text-sm leading-relaxed text-muted-foreground">
          This policy applies to <strong>Mynk</strong>, also titled Tutoring Notes, a web application operated
          by Andrew Mortensen under the Mortensen Apps umbrella. It supplements the
          umbrella privacy policy at{" "}
          <a href="https://www.mortensenapps.com/privacy" target="_blank" rel="noreferrer">
            www.mortensenapps.com/privacy
          </a>{" "}
          with product-specific details. Where this policy is silent, the umbrella
          policy governs.
        </p>

        <Separator className="my-5" />

        <section className="grid gap-4">
          <div>
            <h2 className="heading m-0 text-lg font-normal">What Mynk is</h2>
            <p style={{ margin: "8px 0 0" }}>
              Mynk is the web application these pages describe. It is also titled Tutoring Notes.
              It helps private tutors run a shared whiteboard session, record what the privacy settings allow, and draft notes when notes are on. When the tutor saves, the parent and student can see what was recorded. That save can be notes and a replay, or a replay with no notes.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">What data we collect</h2>
            <ul style={{ margin: "8px 0 0", paddingLeft: 20, lineHeight: 1.7 }}>
              <li><strong>Account information:</strong> email address, hashed password, and optional display name when you create a tutor account.</li>
              <li><strong>Optional phone number</strong> (tutor/admin accounts only, collected only if you enable two-factor authentication via text message — never required).</li>
              <li><strong>Session notes:</strong> student names, session dates, topics, homework, assessment, plan, and links you enter.</li>
              <li><strong>Session audio recordings</strong>, when any of that audio is saved (stored in Vercel Blob — see below). Online, if audio recording is off, the tutor&apos;s voice can still be saved. In person, audio recording off saves no audio.</li>
              <li><strong>Whiteboard session data</strong>, when whiteboard recording is on: timestamped stroke logs, optional PDF or image inserts, and a session snapshot for replay. When whiteboard recording is off, the board is deleted from our servers after the session ends.</li>
              <li><strong>Parent or guardian email addresses</strong> you enter for that student, including for an invite or an optional reminder.</li>
              <li><strong>Outbound email logs</strong> (subject, recipient, body text, share link) retained for delivery troubleshooting.</li>
              <li><strong>Feedback submissions</strong> (message, optional contact email, and submitter IP address retained for abuse prevention on the public form).</li>
              <li><strong>Waitlist entries</strong> (email and optional name) submitted through interest forms or contact, retained for outreach.</li>
              <li><strong>Gmail OAuth tokens</strong> if you use &ldquo;Connect Gmail&rdquo; (see Google account and Gmail below).</li>
              <li><strong>Google Calendar OAuth tokens</strong> if you use &ldquo;Connect Google Calendar&rdquo; (see Google Calendar below).</li>
              <li><strong>Calendar subscription feed token</strong> — an opaque secret URL we generate if you use the ICS/webcal subscription feed (see Calendar subscription feed below).</li>
              <li><strong>Standard technical logs</strong> (IP address, user agent, timestamps) collected by our hosting provider for security and reliability.</li>
              <li><strong>LearnerProfile information:</strong> a student&rsquo;s name entered when creating a student profile. For students under 13, this is personal information subject to COPPA protections.</li>
              <li><strong>Session transcripts</strong>, only when session notes are on, made from the saved audio by OpenAI (see below). If notes are off, there is no transcript, even if audio was saved.</li>
              <li><strong>Parent or guardian contact information</strong> collected during the account-claim and consent flow for students, including for verifiable parental consent purposes for students under 13.</li>
            </ul>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">How we use your data</h2>
            <p style={{ margin: "8px 0 0" }}>
              Your data is used solely to operate the product: signing you in, storing and
              displaying notes / audio / whiteboard sessions, generating share links, and
              sending the email updates you choose to send. We do <strong>not</strong> sell
              Google user data, and we do <strong>not</strong> sell personal information to
              data brokers, advertising platforms, or cold callers.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Sharing, disclosure, and recipients</h2>
            <p style={{ margin: "8px 0 0" }}>
              We share or disclose information only as needed to run the product, as
              described below.
            </p>
            <ul style={{ margin: "8px 0 0", paddingLeft: 20, lineHeight: 1.7 }}>
              <li>
                <strong>Google.</strong> When you connect a Google account, use Gmail, or
                connect Google Calendar through the app, data needed for that feature is
                processed by Google under Google&apos;s terms and your Google account
                settings (OAuth tokens, API calls to send mail you initiate, Calendar API
                calls the product documents, and metadata Google logs as part of those
                APIs). We do not control Google&apos;s servers; we follow Google&apos;s
                applicable API and limited-use requirements for data we receive from
                Google APIs.
              </li>
              <li>
                <strong>Infrastructure and service providers.</strong> Tutoring Notes
                runs on hosted infrastructure and uses subprocessors that each handle a
                specific slice of the product:
                <ul style={{ margin: "4px 0 0", paddingLeft: 20, lineHeight: 1.6 }}>
                  <li><strong>Vercel</strong> — application hosting + serverless functions (US region).</li>
                  <li><strong>Neon</strong> — PostgreSQL database (US region).</li>
                  <li><strong>Vercel Blob</strong> — object storage for session audio and for whiteboard snapshots, when those are saved (US region).</li>
                  <li><strong>OpenAI</strong> — AI note generation and audio transcription. See AI note generation section below.</li>
                </ul>
              </li>
              <li>
                <strong>People you direct us to contact.</strong> When you send an
                email or share content from the app (for example a session update to a
                parent&apos;s address), the recipient receives the information you chose
                to send.
              </li>
              <li>
                <strong>Legal and safety.</strong> We may disclose information if
                required by law, regulation, legal process, or to protect the rights,
                safety, and security of users, the public, or our services.
              </li>
              <li>
                <strong>Business transfers.</strong> If we are involved in a merger,
                acquisition, or asset sale, user information may be transferred as part
                of that transaction; we will require the successor to honor commitments
                consistent with this policy or notify you as applicable law requires.
              </li>
            </ul>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Google account and Gmail (Connect Gmail)</h2>
            <p style={{ margin: "8px 0 0" }}>
              When you click &ldquo;Connect Gmail,&rdquo; the app requests permission to send
              email on your behalf using the <strong>Gmail API</strong>{" "}
              (<code>gmail.send</code> scope) and to read your email address{" "}
              (<code>userinfo.email</code> scope).               These permissions are used exclusively
              to send an optional reminder from your Gmail account when you click
              Email a reminder in the app. The parent or student already sees what was recorded, when you save. We do <strong>not</strong> read, search,
              index, modify, or delete any of your existing emails. Google user data we
              receive through Gmail APIs is used only to provide the user-facing email-
              sending feature you asked for, consistent with Google&apos;s applicable API
              and Limited Use requirements.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              We store a refresh token so the app can send on your behalf without asking
              you to sign in each time. OAuth tokens and related credentials are kept in
              server-side configuration or secure database storage, never embedded in
              web pages or public repositories. You can disconnect Gmail at any time
              from Settings → Email, which deletes the stored token; you can also revoke
              access directly from your Google Account security settings.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Google Calendar (Connect Google Calendar)</h2>
            <p style={{ margin: "8px 0 0" }}>
              When you click &ldquo;Connect Google Calendar,&rdquo; the app requests permission to
              access your Google Calendar using the <strong>Google Calendar API</strong>{" "}
              (<code>calendar.events.owned</code> scope) and to read your email address (
              <code>userinfo.email</code> scope) only. When a connection is active, we create,
              update, and delete events on your <strong>primary</strong> Google Calendar that
              correspond to scheduled tutoring sessions you manage in the app. We do{" "}
              <strong>not</strong> use push notifications, webhooks, two-way sync, or CalDAV for
              Google Calendar, and we do not modify calendars you do not own. If Google Calendar
              write fails, your in-app schedule still saves — calendar sync is best-effort. Google
              user data we receive through Calendar APIs is used only to provide the scheduling
              features you asked for, consistent with Google&apos;s applicable API and Limited Use
              requirements.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              We store a refresh token so the app can sync without asking you to sign in each time.
              OAuth tokens and related credentials are kept in server-side configuration or secure
              database storage, never embedded in web pages or public repositories. You can disconnect
              Google Calendar at any time from Settings → Calendar integrations. Disconnect{" "}
              <strong>deletes the stored token on our servers and makes no further Google Calendar API
              calls</strong>; it does <strong>not</strong> remove events that were already written to
              your Google Calendar — you can delete those in Google Calendar if you choose. You can
              also revoke access directly from your Google Account security settings.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Calendar subscription feed (ICS / webcal)</h2>
            <p style={{ margin: "8px 0 0" }}>
              If you copy the calendar subscription URL from Settings → Calendar integrations, your
              calendar app (for example Apple Calendar, Google Calendar via &ldquo;From URL,&rdquo; or
              Outlook) will <strong>poll</strong> that URL on its own schedule to download an ICS
              feed of your upcoming scheduled sessions. We do not push updates to your device; the
              feed is read-only from the calendar app&apos;s perspective. Session titles in the feed
              and in Google Calendar events we create use the student&apos;s <strong>first name and
              last initial</strong> (for example, &ldquo;Tutoring — Maya R.&rdquo;).
            </p>
            <p style={{ margin: "8px 0 0" }}>
              The subscription URL acts like a bearer secret — anyone with the link can fetch your
              schedule until you revoke or rotate the feed token. Because calendar clients poll
              continuously, <strong>Google&apos;s, Apple&apos;s, and Microsoft&apos;s calendar
              services may fetch this feed on a recurring basis</strong> after you subscribe; refresh
              timing is controlled by each client (Google Calendar typically refreshes external URL
              subscriptions on the order of many hours, not immediately). Treat the URL like a
              password and revoke it if it may have leaked.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Live whiteboard session encryption key</h2>
            <p style={{ margin: "8px 0 0" }}>
              For live whiteboard sessions created after this release, our servers generate and store
              an encryption key used to protect real-time whiteboard sync. The key is{" "}
              <strong>encrypted at rest</strong> in our database. We provide it only to the{" "}
              <strong>signed-in tutor</strong> for that session and to the{" "}
              <strong>signed-in learner or parent</strong> authorized for that session (a parent may
              join as their child when their account owns the learner profile). We do not publish the
              key in email or share links. Older sessions created before this release continue to rely
              on the key in the link the tutor shared.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">AI note generation (OpenAI)</h2>
            <p style={{ margin: "8px 0 0" }}>
              When session notes are on, the saved audio is transcribed by OpenAI and the notes are drafted from it. Transcription is for English speech. If notes are off, the audio is not transcribed and no notes are drafted, even if audio was saved.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              OpenAI&apos;s API data usage policy states that data submitted through the
              API is <strong>not used to train their models</strong>. See{" "}
              <a href="https://openai.com/enterprise-privacy" target="_blank" rel="noreferrer">
                OpenAI&apos;s API data usage policy
              </a>{" "}
              for details.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Session audio recordings (Vercel Blob)</h2>
            <p style={{ margin: "8px 0 0" }}>
              When a whiteboard session is recorded, the audio is stored in{" "}
              <strong>Vercel Blob</strong> (private, US region). Audio is never publicly
              accessible. Playback goes through the app for the signed-in tutor, parent, or
              student, not through a public link. Playback uses authenticated, session-scoped
              URLs served through our application, not direct public blob links.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              When session notes are on, those recordings are sent to <strong>OpenAI</strong> via the{" "}
              <code>/v1/audio/transcriptions</code> endpoint so the notes can be drafted. The student&apos;s voice is included only if audio recording saved it. If notes are off, the recording is not sent for transcription. OpenAI acts as a{" "}
              <strong>subprocessor</strong> processing audio on our instructions under a
              data processing agreement; audio data is <strong>not used to train</strong>{" "}
              OpenAI&rsquo;s models. Audio is not shared with any other third party.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              Audio recordings of tutoring sessions may contain the voices of students,
              including students under 13. Audio of students under 13 is collected only with
              verifiable parental consent. Online, if audio recording is off, the child&apos;s voice is left out of the saved recording. The tutor&apos;s microphone can still be saved. It is transcribed only when session notes are on. In person, audio recording off saves no audio, because one microphone would catch everyone. The whiteboard follows its own setting. See the{" "}
              <strong>Children&rsquo;s data and parental rights (COPPA)</strong> section
              below for how long we keep that information and how to exercise your rights.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              A self-learner agrees to session recording when they set up their account, and
              can turn online sessions, audio recording, whiteboard recording, or notes off later
              in their settings. Audio recording off works the same way as for a child.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              The signed-in parent or student can play back what was recorded: the audio, the board, or both. Replay does not need notes to be on. There is no separate switch that adds the audio back. If the board was not saved, replay says so.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">What each switch does</h2>
            <p style={{ margin: "8px 0 0" }}>
              Online sessions. On, the student can join an online session with video and audio. Off, an online session cannot be started or joined. In person is not controlled by this switch.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              Audio. On, session audio is saved. Off, online, the student&apos;s voice is left out and the tutor&apos;s microphone can still be saved. Off, in person, no audio is saved, because one microphone would catch everyone. The whiteboard follows its own setting. Saved audio is transcribed only when notes are on.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              Whiteboard. On, the board is saved and can be replayed. Off, the board still works during the session. After the session ends, the saved board is deleted from our servers, as described under Data retention and deletion.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              Notes. On, notes are drafted from the saved audio. Transcription is for English speech. Off, nothing is transcribed and no notes are drafted, even if audio was saved.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              During the session, the tutor and the student can both see when audio recording, the whiteboard, or notes are off.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Where data is stored</h2>
            <p style={{ margin: "8px 0 0" }}>
              Data is stored in a PostgreSQL database hosted on <strong>Neon</strong>{" "}
              (US region). The application is hosted on <strong>Vercel</strong>. Both
              providers maintain their own security and compliance practices.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Data retention and deletion</h2>
            <p style={{ margin: "8px 0 0" }}>
              We retain data as long as your account exists and as needed to provide the
              service and meet legal obligations. Tutors can delete individual students
              and notes from within the app. If you want your account or all associated
              data deleted, contact us at the email below and we will process the request
              promptly.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              <strong>Children&rsquo;s personal information — retention (COPPA
              §312.10).</strong> Session audio recordings, session transcripts, session
              notes, LearnerProfile information (name), and parent or guardian contact
              information for students who are minors are retained for the duration of
              the active tutor–student relationship while your account remains in use. We
              keep session history until the tutor deletes it or you ask us to, so
              tutors and parents can review progress. Verified deletion requests from a parent or legal
              guardian (see Children&rsquo;s data and parental rights below) are honored
              promptly. We do delete one kind of data on its own: when whiteboard recording is off, the board from that session is deleted from our servers after the session ends. A later pass removes anything still uploading, and a failed pass is tried again. That is not a general retention schedule for audio, transcripts, or notes. Those stay until the tutor deletes that session, or you ask Mynk to delete them. Turning whiteboard recording off does not delete a board already saved from an earlier session.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              While a session runs, the tutor&apos;s browser keeps a recovery copy of the board on that device so a dropped connection does not lose the drawing. That copy is removed when the session ends on that device. If the session ended somewhere else, it is removed the next time the tutor opens that student&apos;s workspace on that device.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              Our database keeps backup history for a limited period. A file removed from storage can remain recoverable for a limited period. This policy does not state a number of days for either.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              To ask Mynk to delete a recording or other personal information, email <a href="mailto:arangarx+tutoringnotes@gmail.com">arangarx+tutoringnotes@gmail.com</a>. Mynk completes that request within 30 days.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              After an account is deleted, we keep a record of the consent choices that were
              made: which options were on or off, and when. That record does not include the
              person’s name or email. After a tutor deletes a session or a student, a record
              of the consent choices and dates remains.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Security</h2>
            <p style={{ margin: "8px 0 0" }}>
              We use commercially reasonable safeguards appropriate to the sensitivity of
              tutoring data and the nature of our hosted software:
            </p>
            <ul style={{ margin: "8px 0 0", paddingLeft: 20, lineHeight: 1.7 }}>
              <li><strong>Encryption in transit.</strong> All connections to the application use HTTPS (TLS).</li>
              <li><strong>Password storage.</strong> Tutor account passwords are hashed with bcrypt before storage; raw passwords are never written to logs or the database.</li>
              <li><strong>Two-factor authentication.</strong> Teaching accounts require two-factor sign-in. The code is emailed by default. An authenticator app or a text message is a choice. <strong>When SMS two-factor is enabled</strong> (the <strong>Mynk</strong> SMS two-factor authentication program), we send one-time codes via <strong>Twilio</strong> (a third-party SMS provider) to the US phone number the tutor confirmed at opt-in. Twilio does not receive student session data. We do not sell or share SMS opt-in data or personal information with third parties for marketing purposes.</li>
              <li><strong>Hosting and data stores.</strong> We rely on Vercel and Neon&apos;s protections for servers, databases, and object storage (access controls, network isolation, and encryption at rest where the vendor provides it by default for the tiers we use).</li>
              <li><strong>Authentication and access.</strong> Every tutor request requires sign-in. An organization owner, admin, or scheduler can see learners that organization entered, including learners they did not personally teach. The organization enters the learner. A scheduler sees the name, a short brief, and a short reason when a booking is blocked, and does not see parent email, consent choices, or notes. A private tutor still sees only their own students.</li>
              <li><strong>Secrets and OAuth tokens.</strong> API keys, client secrets, and OAuth refresh tokens are kept in server-side configuration or secure storage — not embedded in web pages or public repositories.</li>
              <li><strong>Limited use of Google data.</strong> Google user data obtained through Google APIs is used only to provide the user-facing features you asked for (for example sending mail you trigger, or a Calendar connection you initiate), consistent with this policy and Google&apos;s applicable Limited Use requirements.</li>
            </ul>
            <p style={{ margin: "8px 0 0" }}>
              No method of transmission or storage is 100% secure; if you have a specific
              security concern, contact us using the address below.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Children</h2>
            <p style={{ margin: "8px 0 0" }}>
              Mynk is used by tutors, parents, and students. A session follows the consent
              recorded for that student. The parent or self-learner records that consent in
              their account. Minors do not have tutor accounts.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              When a parent or a self-learner has finished account setup, consent is recorded in that Mynk account before a session can start. That is true online and in person. A parent records it for a child. A self-learner records it for themselves. Without that record, a session cannot start. The online-sessions switch controls online sessions only. In person, the recording switches decide what is saved.
            </p>
            <p style={{ margin: "8px 0 0" }}>
              Parent or student share links are tokenized and revocable. Opening one requires
              sign-in to the parent or student account. If you believe a tutor has shared a minor&apos;s
              information without appropriate consent, or that a child&apos;s personal
              information has been collected inappropriately, contact us at the email
              below and we will address it.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Children&rsquo;s data and parental rights (COPPA)</h2>
            <p style={{ margin: "8px 0 0" }}>
              Tutoring Notes is a platform designed for K–12 tutoring and knowingly
              collects personal information from students who may be under 13. We are
              subject to the Children&rsquo;s Online Privacy Protection Act (COPPA),
              16&nbsp;CFR Part&nbsp;312. We require verifiable parental consent before
              collecting personal information from or about a child under 13.
            </p>

            <p style={{ margin: "8px 0 0" }}>
              <strong>What children&rsquo;s personal information we collect and why.</strong>{" "}
              For a student under 13, personal information we collect and process includes:
            </p>
            <ul style={{ margin: "8px 0 0", paddingLeft: 20, lineHeight: 1.7 }}>
              <li><strong>Session audio recordings.</strong> When audio recording is on, this
                includes the child&rsquo;s voice. Online, if audio recording is off, the
                child&rsquo;s voice is left out and the tutor&rsquo;s microphone can still be
                saved. In person, audio recording off saves nothing.</li>
              <li><strong>Session transcripts</strong>, only when session notes are on, made from the saved audio via OpenAI (subprocessor) for note generation. If notes are off, there is no transcript.</li>
              <li><strong>Whiteboard drawings</strong>, when whiteboard recording is on. When it is off, the board is deleted from our servers after the session ends.</li>
              <li><strong>Session notes</strong> created by or for the tutor summarizing
                session content, topics, and progress related to the student.</li>
              <li><strong>LearnerProfile information</strong> — the student&rsquo;s name
                — to identify the student and provide contextual note generation.</li>
              <li><strong>Parent or guardian contact information</strong> (email) collected
                during the account-claim and consent process for communication and
                consent purposes.</li>
            </ul>

            <p style={{ margin: "8px 0 0" }}>
              <strong>Subprocessors handling children&rsquo;s data.</strong> When session notes are on, session audio is transmitted to <strong>OpenAI</strong> via the{" "}
              <code>/v1/audio/transcriptions</code> endpoint for transcription only. It is not sent for transcription when notes are off.
              OpenAI acts as a subprocessor operating under a data processing agreement
              on our instructions; child audio is <strong>not used to train</strong>{" "}
              OpenAI&rsquo;s models. Session data is stored in{" "}
              <strong>Vercel Blob</strong> (audio files) and{" "}
              <strong>Neon</strong> (database records), both US-region. A connected Google
              Calendar, or a calendar app subscribed to the tutor&rsquo;s feed, receives an
              event titled with the student&rsquo;s first name and last initial. A subject or
              note on that appointment is included on the event.
            </p>

            <p style={{ margin: "8px 0 0" }}>
              <strong>How we use children&apos;s personal information.</strong> Children&apos;s personal information is used to run the tutoring session and, when the matching switch is on, to save that part of it, transcribe it, and draft notes. Online, if audio recording is off, the child&apos;s voice is left out. When the tutor saves, the parent or student can see what was recorded — notes, a replay, or both — in their signed-in account. We do not use children&apos;s personal information for advertising, profiling, or any purpose unrelated to the child&apos;s tutoring sessions.
            </p>

            <p style={{ margin: "8px 0 0" }}>
              <strong>Retention (COPPA §312.10).</strong> Session audio recordings,
              transcripts, and notes, together with LearnerProfile information (name) and
              parent contact information, are retained for the duration of the active
              tutor–student relationship while your account remains in use. We keep
              session history until the tutor deletes it or you ask us to, so tutors and
              parents can review progress. Verified deletion requests from a parent or legal
              guardian are honored promptly (see Parental rights below). We do delete one kind of data on its own: when whiteboard recording is off, the board from that session is deleted from our servers after the session ends. A later pass removes anything still uploading, and a failed pass is tried again. That is not a general retention schedule for audio, transcripts, or notes. Those stay until the tutor deletes that session, or you ask Mynk to delete them. Turning whiteboard recording off does not delete a board already saved from an earlier session. After a tutor deletes a session or a student, a record of the consent choices and dates remains.
            </p>

            <p style={{ margin: "8px 0 0" }}>
              <strong>Parental rights.</strong> As a parent or legal guardian, you have
              the right to:
            </p>
            <ul style={{ margin: "8px 0 0", paddingLeft: 20, lineHeight: 1.7 }}>
              <li>Review the personal information we have collected from your child.</li>
              <li>Direct us to delete your child&rsquo;s personal information.</li>
              <li>Revoke consent and refuse to permit further collection or use of your
                child&rsquo;s personal information. Turning a consent off stops that new collection. A change applies to a session that has not started. A session that has started keeps what it started with. Online, if audio recording is off, the tutor&apos;s microphone can still be saved. It is transcribed only when notes are on. In person, audio recording off saves no audio. When whiteboard recording is off, the board from that session is deleted from our servers after the session ends. A board saved from an earlier session is not deleted by turning the switch off.</li>
            </ul>
            <p style={{ margin: "8px 0 0" }}>
              To exercise any of these rights, contact us at{" "}
              <a href="mailto:arangarx+tutoringnotes@gmail.com">arangarx+tutoringnotes@gmail.com</a>.
              We will comply with verified requests as required by COPPA
              (16&nbsp;CFR&nbsp;§312.6).
            </p>

            <p style={{ margin: "8px 0 0" }}>
              <strong>Consent revocation and data already collected (two tracks).</strong>{" "}
              Session audio recordings, transcripts, and notes are created only with a
              parent or guardian&rsquo;s consent. Turning a consent off stops that new collection. A change applies to a session that has not started. A session that has started keeps what it started with. Online, if audio recording is off, the tutor&apos;s microphone can still be saved. It is transcribed only when notes are on. In person, audio recording off saves no audio. When whiteboard recording is off, the board from that session is deleted from our servers after the session ends. A board saved from an earlier session is not deleted by turning the switch off. It does not automatically delete content already created under your prior consent. As a parent or legal guardian, you may request to
              review or delete your child&rsquo;s personal information at any time by
              contacting us at{" "}
              <a href="mailto:arangarx+tutoringnotes@gmail.com">arangarx+tutoringnotes@gmail.com</a>.
              We honor verified requests as required by the Children&rsquo;s Online
              Privacy Protection Act (COPPA).
            </p>

            <p style={{ margin: "8px 0 0" }}>
              <strong>Educational use by the tutor.</strong> With parental consent, a
              child&apos;s session recordings, transcripts, notes, and whiteboard drawings, when they were saved, may be used by
              the tutor for that child&rsquo;s instruction — for example, reviewing past
              sessions to plan future lessons. This consent is part of account setup.
              Turning a consent off stops that new collection. It does not remove content
              the tutor already has. A parent can ask Mynk to delete the account and its
              data. Deleting only some of it is a special request.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Changes</h2>
            <p style={{ margin: "8px 0 0" }}>
              We may update this policy from time to time. The &ldquo;Last updated&rdquo; date
              above will change when we do. Material changes may also be communicated
              in-product or by email where practical. Continued use of the app after
              changes means you accept the updated policy.
            </p>
          </div>

          <div>
            <h2 className="heading m-0 text-lg font-normal">Contact</h2>
            <p style={{ margin: "8px 0 0" }}>
              For privacy questions, data deletion requests, or concerns specific to
              Tutoring Notes, email{" "}
              <a href="mailto:arangarx+tutoringnotes@gmail.com">arangarx+tutoringnotes@gmail.com</a>.
              For general Mortensen Apps inquiries, see{" "}
              <a href="https://www.mortensenapps.com/" target="_blank" rel="noreferrer">
                www.mortensenapps.com
              </a>.
            </p>
          </div>
        </section>

        <Separator className="my-5" />

        <p className="text-[13px] text-muted-foreground">
          <Link href="/">Home</Link> · <Link href="/terms">Terms</Link> ·{" "}
          <a href="https://www.mortensenapps.com/privacy" target="_blank" rel="noreferrer">
            Umbrella privacy policy
          </a>
        </p>
    </LegalDocumentShell>
  );
}
