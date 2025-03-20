export function conditionalRender(condition: any, content: React.ReactNode) {
  return condition ? content : null;
}