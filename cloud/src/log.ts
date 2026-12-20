export interface RequestLine {
  method: string;
  route: string;
  status: number;
  code?: string;
  error?: string;
  ms: number;
}

export function logRequest(line: RequestLine): void {
  console.log(JSON.stringify({ event: "request", ...line }));
}
