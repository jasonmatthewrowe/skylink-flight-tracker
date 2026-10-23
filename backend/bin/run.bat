@echo off
rem @echo off keeps cmd from echoing the expanded command line, which contains
rem -Dpassword=... and was being captured verbatim into raw.log / raw_dump*.txt.
java %* -jar "%~dp0..\lib\jumpstart-jar-with-dependencies.jar"
