Run `npm run samples` to generate test files here (they are git-ignored):

| File | What happens |
| --- | --- |
| photo.png, photo.jpg | Thumbnail created, job COMPLETED |
| report.pdf | 3 pages, title and author read, job COMPLETED |
| not-really.pdf | Text file named .pdf: the Lambda rejects it (FAILED, validation, no retry) |
| broken.pdf, broken.png | Correct header, corrupt body: worker fails 3 times, message goes to the DLQ, alarm fires |
