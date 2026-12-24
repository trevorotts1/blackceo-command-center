import type {NextConfig} from 'next'
const config:NextConfig={
  poweredByHeader:false,
  turbopack:{root:__dirname},
  serverExternalPackages:['pg'],
  outputFileTracingIncludes:{'/api/render':['./src/templates/**/*']},
  async headers(){
    return [{source:'/:path*',headers:[
      {key:'X-Content-Type-Options',value:'nosniff'},
      {key:'X-Frame-Options',value:'DENY'},
      {key:'Referrer-Policy',value:'same-origin'},
      {key:'Content-Security-Policy',value:"object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data: blob:"}
    ]},{source:'/api/:path*',headers:[{key:'Cache-Control',value:'private, no-store'}]}]
  }
}
export default config
