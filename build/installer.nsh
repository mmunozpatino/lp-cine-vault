; Antes de instalar o desinstalar, cierra el servicio de fondo y la app. El servicio corre con el mismo .exe que la
; app, con un supervisor que lo vuelve a levantar si se cae: por eso primero se le pide frenar de verdad (se deja
; service.stop en la carpeta de datos y se espera a que service.lock desaparezca, hasta 10 segundos), y recién después
; se cierra lo que quede. El cierre forzado es solo de "LP Cine Vault.exe": nunca toca a la app anterior ("LP Media Center").
; Si no hay servicio andando (no hay service.lock), no espera nada.
!macro lpStopService id
  IfFileExists "$PROFILE\.lp-cine-vault\service.lock" 0 lpNoService_${id}
  FileOpen $0 "$PROFILE\.lp-cine-vault\service.stop" w
  FileClose $0
  StrCpy $1 0
  lpWait_${id}:
    IfFileExists "$PROFILE\.lp-cine-vault\service.lock" 0 lpNoService_${id}
    IntOp $1 $1 + 1
    IntCmp $1 50 lpNoService_${id} 0 lpNoService_${id}
    Sleep 200
    Goto lpWait_${id}
  lpNoService_${id}:
  nsExec::Exec 'taskkill /F /IM "LP Cine Vault.exe"'
  Sleep 1000
!macroend

!macro customInit
  !insertmacro lpStopService init
!macroend

!macro customUnInit
  !insertmacro lpStopService uninit
!macroend
