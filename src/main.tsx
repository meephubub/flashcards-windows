import React from "react";
import ReactDOM from "react-dom/client";
import { AppErrorBoundary } from "./AppErrorBoundary";
import { DecksActionSearchBar } from "./action-search-bar";
import "./index.css";
import { StudyCardEditorWindow } from "./StudyCardEditorWindow";
import UpdateChecker from "./UpdateChecker";

const params = new URLSearchParams(window.location.search);
const view = params.get("view");

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      {view === "study-card-editor" ? (
        <StudyCardEditorWindow />
      ) : (
        <>
          <DecksActionSearchBar />
          <UpdateChecker />
        </>
      )}
    </AppErrorBoundary>
  </React.StrictMode>,
);
