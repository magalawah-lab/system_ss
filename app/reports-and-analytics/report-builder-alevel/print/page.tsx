"use client";

import React, { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useSchoolData } from "../../../context/SchoolDataContext";
import { ALevelReportCard } from "../ALevelReportCardPDF";

function PrintAllALevelReportCardsContent() {
  const [isHydrated, setIsHydrated] = useState(false);
  const printed = useRef(false);
  const search = useSearchParams();
  const classIndex = Number(search.get("classIndex")) || 0;
  const streamIndex = Number(search.get("streamIndex")) || 0;

  const { classes } = useSchoolData();

  const cls = classes[classIndex];
  const stream = cls?.streams?.[streamIndex];
  const students = stream?.students ?? [];

  useEffect(() => {
    setIsHydrated(true);
  }, []);

  // One print dialog for the whole stream, once the class data is in.
  useEffect(() => {
    if (printed.current || !isHydrated || !cls || !stream || students.length === 0) return;
    printed.current = true;
    const t = setTimeout(() => {
      window.print();
    }, 500);
    return () => clearTimeout(t);
  }, [isHydrated, cls, stream, students.length]);

  if (!cls || !stream) {
    return <div className="p-8 text-center">Report data not found.</div>;
  }

  return (
    <div className="print-all-container">
      {isHydrated && students.map((student, studentIdx) => (
        <div key={student.id}>
          <ALevelReportCard studentIdOverride={student.id} autoPrint={false} />

          {/* Page Break */}
          {studentIdx < students.length - 1 && <div className="page-break"></div>}
        </div>
      ))}

      <style jsx global>{`
        .page-break {
          page-break-after: always;
          break-after: page;
          height: 0;
        }

        @media print {
          @page {
            size: A4;
            margin: 0.5cm;
          }

          body {
            background: white;
            margin: 0;
            padding: 0;
          }

          .print-all-container {
            width: 100%;
            max-width: 100%;
            margin: 0;
            padding: 0;
          }
        }
      `}</style>
    </div>
  );
}

export default function PrintAllALevelReportCardsPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center">Loading reports...</div>}>
      <PrintAllALevelReportCardsContent />
    </Suspense>
  );
}
