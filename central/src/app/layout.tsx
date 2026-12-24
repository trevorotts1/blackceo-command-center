import './globals.css'
export const metadata={title:'Ad to Text',robots:{index:false,follow:false}}
export default function Root({children}:{children:React.ReactNode}){
  return <html lang="en"><body>{children}</body></html>
}
