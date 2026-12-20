/**
 * @jest-environment jsdom
 */

import React from "react";
import { render, screen, within } from "@testing-library/react";
import {
  TutorStudentNoteExpandedBody,
} from "@/components/notes/TutorStudentNoteExpandedBody";

describe("TutorStudentNoteExpandedBody (Phase 0d)", () => {
  const baseProps = {
    topics: "",
    homework: "",
    assessment: "",
    nextSteps: "",
    linksJson: "[]",
    recordings: [],
  };

  it("shows WB replay link from recording.whiteboardSessionId when note row lacks sessions", () => {
    render(
      <TutorStudentNoteExpandedBody
        {...baseProps}
        studentId="stu-42"
        whiteboardSessions={[]}
        recordings={[
          {
            id: "rec-9",
            mimeType: "audio/webm",
            durationSeconds: 8,
            whiteboardSessionId: "wb-from-rec",
          },
        ]}
      />
    );

    const link = screen.getByRole("link", {
      name: /watch the whiteboard recording/i,
    });
    expect(link).toHaveAttribute(
      "href",
      "/admin/students/stu-42/whiteboard/wb-from-rec/workspace?surface=replay"
    );
  });

  it("shows whiteboard replay link when whiteboardSessions is non-empty", () => {
    render(
      <TutorStudentNoteExpandedBody
        {...baseProps}
        studentId="stu-42"
        whiteboardSessions={[{ id: "wb-sess-1" }]}
      />
    );

    const section = screen.getByTestId("tutor-note-wb-links");
    const link = within(section).getByRole("link", {
      name: /watch the whiteboard recording/i,
    });
    expect(link).toHaveAttribute(
      "href",
      "/admin/students/stu-42/whiteboard/wb-sess-1/workspace?surface=replay"
    );
  });

  it("omits whiteboard replay link when no whiteboardSessions", () => {
    render(
      <TutorStudentNoteExpandedBody
        {...baseProps}
        studentId="stu-42"
        whiteboardSessions={[]}
      />
    );

    expect(screen.queryByTestId("tutor-note-wb-links")).toBeNull();
    expect(
      screen.queryByRole("link", { name: /watch the whiteboard recording/i })
    ).toBeNull();
  });

  it("hides replay and audio for a session this viewer cannot open, and names the tutor", () => {
    render(
      <TutorStudentNoteExpandedBody
        {...baseProps}
        studentId="stu-42"
        whiteboardSessions={[
          { id: "wb-other", openable: false, taughtByName: "other-tutor" },
        ]}
        recordings={[
          {
            id: "rec-other",
            mimeType: "audio/webm",
            durationSeconds: 8,
            whiteboardSessionId: "wb-other",
            openable: false,
          },
        ]}
      />
    );

    expect(
      screen.queryByRole("link", { name: /watch the whiteboard recording/i })
    ).toBeNull();
    expect(document.querySelector('audio[src="/api/audio/admin/rec-other"]')).toBeNull();
    expect(screen.getByText("Taught by other-tutor")).toBeTruthy();
  });

  it("names each tutor once when several hidden sessions share a teacher", () => {
    render(
      <TutorStudentNoteExpandedBody
        {...baseProps}
        studentId="stu-42"
        whiteboardSessions={[
          { id: "wb-other-1", openable: false, taughtByName: "other-tutor" },
          { id: "wb-other-2", openable: false, taughtByName: "other-tutor" },
        ]}
      />
    );

    expect(screen.getAllByText("Taught by other-tutor")).toHaveLength(1);
  });
});
